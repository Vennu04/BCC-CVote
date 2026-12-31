import logging

import time

from flask import Blueprint, Response, current_app, request, jsonify, stream_with_context
from flask_jwt_extended import jwt_required, get_jwt_identity
from bson import ObjectId
from datetime import datetime, timedelta

from .. import mongo, limiter
from ..services.auction_plan import effective_category, plan_for
from ..services.settings import get_auction_rules
from ..utils.auth import auction_admin_required, can_run_auctions, get_current_user, captain_required
from ..utils.audit import log_action
from ..services.notifications import notify_event
from ..utils.time_utils import format_ist, to_iso_utc, utcnow
from ..services.next_match import next_match_context, next_match_label

auction_bp = Blueprint("auction", __name__)
logger = logging.getLogger(__name__)

# Every auctioned player sits in exactly one of these five groups, each split evenly
# in half between the two captains (Extra Power is two independent sections, not one
# combined pool — see admin's rules).
# "power" is the Power ALL-ROUNDERS group (the key predates the 2026-10-10 split of
# Power into all-rounders and batters, and is kept so every existing player and past
# auction stays valid); "power_batsman" is the Power BATTERS group added by that split.
AUCTION_GROUPS = ("extra_power_allrounder", "extra_power_batsman", "power", "power_batsman", "classic")
POINTS_BUDGET = 17
STARTING_PRICE = 8.5
TARGET_ROSTER_SIZE = 11
SESSION_MINUTES = 25
# If a released player sits with NEITHER captain placing a single bid NOR a
# single drop for this long, they're auto-dropped the same way an explicit
# mutual pass already works — see _maybe_timeout_current_player.
PLAYER_RELEASE_TIMEOUT_SECONDS = 30
MIN_AUCTION_POOL_SIZE = 20  # a side can field 10, per admin's call — no longer requiring a full XI
MAX_ROSTER_SIZE_PER_SIDE = 14  # 14+14 = 28 max auctioned players total, captains excluded
# The numbers above are only the defaults — admins can change them any time
# in All tools › Settings (services/settings.py); the live values are read
# with get_auction_rules().

# Release order within a category is driven by batting/bowling stats, not admin
# choice (admin can only pick WHICH CATEGORY to release from next, never which
# player within it — see release_player).
#
# extra_power_batsman is graded on batting only (this is the one group that's
# explicitly a pure-batting pool). The other three groups (extra_power_allrounder,
# power, classic) are graded on both skills combined via a direct signed sum:
# battingAverage - bowlingAverage as the primary key, strikeRate - economy as
# the secondary key (admin's explicit call — simple to reason about, though it
# means a stat with larger typical magnitude has more pull on the ranking).
# Any remaining tie is broken by attendance_percentage descending.
BATSMAN_ONLY_GROUPS = ("extra_power_batsman", "power_batsman")


def _auction_match_label(auction):
    """"Hawks vs Royals" (or the slot's day + time for fixed slots) — lets
    the live auction screen say which match it's for."""
    try:
        slot = mongo.db.match_slots.find_one({"_id": ObjectId(auction.get("slot_id"))})
    except Exception:
        slot = None
    if not slot:
        return None
    if slot.get("team_a_name") and slot.get("team_b_name"):
        return f"{slot['team_a_name']} vs {slot['team_b_name']}"
    return f"{slot.get('day', '')} {slot.get('match_time') or slot.get('time_of_day', '')}".strip()


def _get_active_window(slot_id):
    return mongo.db.voting_windows.find_one({"slot_id": slot_id, "is_active": True})


def _auction_or_404(auction_id):
    try:
        return mongo.db.auctions.find_one({"_id": ObjectId(auction_id)})
    except Exception:
        return None


def _player_doc(auction_id, player_id):
    try:
        return mongo.db.auction_players.find_one({"_id": ObjectId(player_id), "auction_id": auction_id})
    except Exception:
        return None


def _captain_counts(auction, captain_id, group):
    """(count, points spent) for one captain within one group — sold_to is only ever
    set once a player leaves "available", so this needs no extra status filter."""
    players = list(mongo.db.auction_players.find({
        "auction_id": str(auction["_id"]), "category": group, "sold_to": captain_id,
    }))
    return len(players), sum(p.get("sold_price") or 0 for p in players)


def _group_quota(auction, group):
    total = mongo.db.auction_players.count_documents({"auction_id": str(auction["_id"]), "category": group})
    return total // 2


def _captain_points_remaining(auction, captain_id):
    """The 17-point purse only ever pays for the EXTRA bid amount above each
    player's 8.5 base price — the base itself is never drawn from it. A player
    won at 15 (8.5 base + 6.5 extra) costs the winning captain 6.5 points, not
    15. Leftover-free/free-pick wins (sold_price=0) never touch the purse."""
    spent = sum(
        (p.get("sold_price") or 0) - auction["starting_price"]
        for p in mongo.db.auction_players.find({"auction_id": str(auction["_id"]), "sold_to": captain_id})
        if p.get("assigned_via") == "bid"
    )
    return auction["points_budget"] - spent


def _check_leftover_award(auction, group):
    """The instant either captain's count in this group hits quota, every player still
    "available" in the group instantly transfers to the OTHER captain for free — no
    further bidding possible on them."""
    quota = _group_quota(auction, group)
    if quota == 0:
        return
    for captain_id, other_id in (
        (auction["captain_a_id"], auction["captain_b_id"]),
        (auction["captain_b_id"], auction["captain_a_id"]),
    ):
        count, _ = _captain_counts(auction, captain_id, group)
        if count < quota:
            continue
        remaining = list(mongo.db.auction_players.find({
            "auction_id": str(auction["_id"]), "category": group, "status": "available",
        }))
        if not remaining:
            continue
        now = utcnow()
        remaining_ids = [str(p["_id"]) for p in remaining]
        for p in remaining:
            mongo.db.auction_players.update_one(
                {"_id": p["_id"]},
                {"$set": {"status": "free_assigned", "sold_to": other_id,
                          "sold_price": 0, "assigned_via": "leftover_free", "sold_at": now}},
            )
            mongo.db.auction_bids.insert_one({
                "auction_id": str(auction["_id"]), "player_id": str(p["_id"]),
                "captain_id": other_id, "action": "leftover_free", "amount": 0,
                "created_at": now,
            })
        # Matched against the auction's CURRENT state in Mongo, not the
        # `auction` dict passed in -- another worker may have put one of
        # these players up for bidding after that dict was read.
        mongo.db.auctions.update_one(
            {"_id": auction["_id"], "current_player_id": {"$in": remaining_ids}},
            {"$set": {"current_player_id": None}},
        )
        return  # only one side can hit quota first — nothing left to check for this group


def _release_rank_key(player, users_map):
    """Sort key for one candidate within a category's release queue — the
    higher-is-better index each category is scored on (admin's explicit
    formulas, one per category), plus the tie-breaker chain applied only
    when two players land on the exact same index.

    A missing stat (never recorded) is treated as 0 for these formulas
    rather than disqualifying the player from ranking at all (the old
    behavior) — a genuinely stat-less player still gets a real score
    (usually 0) and gets sorted against everyone else by the same
    tie-breaker chain the spec defines, rather than needing a separate
    "no data" bucket.

    extra_power_batsman: Batting Avg x Strike Rate (bowling never
    consulted — explicitly a pure-batting pool).

    extra_power_allrounder: (Batting Avg x Strike Rate) x (1000 / (Bowling
    Avg x Economy)) — MULTIPLICATIVE, so "no bowling record" (bowling avg
    or economy is 0 or missing) can't just zero that factor out (it would
    zero the entire score); it drops the bowling multiplier entirely
    instead, leaving the batting side to stand alone, same end result the
    spec's ADDITIVE formulas get from literally defaulting a term to 0.

    power: (Batting Avg x Strike Rate / 100) + (1000 / (Bowling Avg x
    Economy)) — ADDITIVE, so a missing half of the pair (pure batsman or
    pure bowler) defaults that side to 0 exactly as the spec says, letting
    the other side's contribution stand alone.

    classic: Batting Avg + Strike Rate + bowling bonus — batting/bowling
    stats only, same as every other category. The bowling bonus is (1000 /
    (Bowling Avg x Economy)) when the player has a bowling record, 0
    otherwise — additive, same shape and same has_bowling gate as power's
    bowling term, so a real bowler is never worse off than an otherwise-
    identical non-bowler. Attendance is NOT part of this index (it used to
    scale the whole thing, which meant a player with no attendance record
    scored 0 regardless of how good their batting/bowling actually was —
    removed for the same reason the old subtraction formula was: real
    batting/bowling stats should never get zeroed out by a field that
    isn't a batting or bowling stat). Attendance still only shows up as
    tie-breaker #2 below, same as it does for every other category.

    This used to be a straight subtraction, (Bat + SR) - (Bowl + Econ),
    which inverted the intended incentive: since a missing bowling record
    defaults to 0 and subtracting 0 beats subtracting any real positive
    number, a player who'd never bowled always scored at least as well as
    an equally-batting teammate who actually bowled -- the better that
    second player's bowling stats got, the MORE they were penalized
    relative to doing nothing. Verified against real club data (a
    part-time bowler with a genuinely good economy was ranking below a
    similar batter who'd never bowled at all) before changing this.

    Classic is also the one category where a pure batsman and a genuine
    bowler/all-rounder can both land in the same pool (every other category
    is either batting-only or already selects for bowling ability), so it
    gets an extra GROUP tier ahead of the index above: anyone with a
    bowling record on file (a pure bowler or an all-rounder) is released
    before every pure batsman in the category, full stop — a bowler's
    lowest-index player still comes up before a batsman's highest-index
    player. Within each of those two groups, ranking still runs on the
    index described above.

    Tie-breakers (only reached when the primary index is exactly equal):
    1. Strike Rate / Economy (economy 0 or missing -> 0, not a crash)
    2. Attendance % descending
    3. Name, A-Z (handled by the caller — see get_next_player_in_category)
    """
    user = users_map.get(player["user_id"], {})
    bat = user.get("batting_average") or 0
    bowl = user.get("bowling_average") or 0
    sr = user.get("strike_rate") or 0
    econ = user.get("economy") or 0
    attendance = user.get("attendance_percentage") or 0
    has_bowling = bowl > 0 and econ > 0
    category = player["category"]

    if category in BATSMAN_ONLY_GROUPS:
        primary = bat * sr
    elif category == "extra_power_allrounder":
        primary = bat * sr
        if has_bowling:
            primary *= 1000 / (bowl * econ)
    elif category == "power":
        primary = (bat * sr) / 100
        if has_bowling:
            primary += 1000 / (bowl * econ)
    else:  # classic
        primary = bat + sr
        if has_bowling:
            primary += 1000 / (bowl * econ)

    # Only classic splits into bowler/all-rounder-vs-batsman groups; every
    # other category's group is a constant (1), so this tier changes
    # nothing about their ranking — it just rides along in the tuple.
    group = 1 if (category == "classic" and has_bowling) else 0
    efficiency_ratio = (sr / econ) if econ > 0 else 0
    return (group, primary, efficiency_ratio, attendance)


# A plain-language "why is this player here" sentence for both captains,
# built server-side from the SAME numbers _release_rank_key just computed --
# deliberately not duplicated as a second copy of the formula in the
# frontend (that's exactly how PlayerInsightsCard's old RULE_TEXT strings
# went stale after the per-category formulas below replaced the original
# shared one: the frontend copy was never updated alongside the backend
# rule change it was describing). The frontend only ever displays this
# string verbatim, so there's nothing left to fall out of sync.
def _release_rank_description(player, users_map):
    user = users_map.get(player["user_id"], {})
    bat = user.get("batting_average") or 0
    bowl = user.get("bowling_average") or 0
    sr = user.get("strike_rate") or 0
    econ = user.get("economy") or 0
    has_bowling = bowl > 0 and econ > 0
    category = player["category"]
    _, primary, _, _ = _release_rank_key(player, users_map)
    index = round(primary, 1)

    if category in BATSMAN_ONLY_GROUPS:
        detail = (
            f"This is a pure-batting category — ranked by Batting Avg x Strike Rate. "
            f"Index: {bat} x {sr} = {index}."
        )
    elif category == "extra_power_allrounder":
        if has_bowling:
            detail = (
                f"Ranked by batting output multiplied by a bowling bonus — the better the "
                f"bowling, the bigger the multiplier. Index: {index}."
            )
        else:
            detail = (
                f"Ranked by batting output multiplied by a bowling bonus, but no bowling record "
                f"is on file, so batting stands alone. Index: {index}."
            )
    elif category == "power":
        detail = (
            f"Ranked by batting and bowling contributions added together, so a pure batsman "
            f"or pure bowler still scores fully on their side. Index: {index}."
        )
    else:  # classic
        if has_bowling:
            detail = (
                f"Classic releases bowlers and all-rounders before pure batsmen, so this player's "
                f"bowling record puts them in the first group. Within that group, ranked by batting "
                f"plus a bowling bonus. Index: {index}."
            )
        else:
            detail = (
                f"Classic releases bowlers and all-rounders before pure batsmen, and this player has "
                f"no bowling record on file, so they're ranked here among the pure batsmen — by "
                f"batting alone. Index: {index}."
            )

    # This closing line used to live as a hardcoded, separate sentence in
    # PlayerInsightsCard.jsx ("Admin only chooses which category to release
    # from next...") describing the pre-auto-release manual flow. It went
    # stale the same way the old RULE_TEXT strings did once auto-release
    # shipped: admin's real remaining input is the category ASSIGNMENT made
    # before the auction (Manage Players), not anything chosen live -- the
    # manual "Release Next" button in the admin UI still exists as a
    # fallback override, but auto-release normally beats it to every
    # release, category advancement included. Folded in here so this line
    # can't drift out of sync with the actual flow again either.
    context = (
        "Nobody chooses who comes up next — release order runs automatically once the "
        "auction starts. The only human input was this player's category assignment beforehand."
    )
    return f"{detail} {context}"


def get_next_player_in_category(candidates, category, users_map):
    """Pure ranking function: given the pool of still-available auction_player
    docs for ONE category (already filtered by caller — no Mongo access here,
    so this is unit-testable on its own), returns whichever one should be
    released next, or None if the pool is empty.

    Ranking: _release_rank_key descending (each category's own index formula,
    then strike-rate/economy, then attendance% as tie-breakers), name A-Z as
    the final fallback if every one of those is still tied. Players flagged
    `deprioritized` (both captains passed on them at the base price — see
    drop_player) are held back to the very end of the category's queue,
    after every other player has already been offered, ranked the same way
    within that held-back group.
    """
    queue = order_category_queue(candidates, category, users_map)
    return queue[0] if queue else None


def order_category_queue(candidates, category, users_map):
    """Full release order for ONE category's still-available players --
    exactly the ranking get_next_player_in_category takes the head of, so
    the "coming up" preview can never disagree with what actually releases."""
    def ordered(group):
        # Ascending sort on a fully-negated numeric key == descending on the
        # real values, while the name stays un-negated so its fallback order
        # is natural A-Z instead of reversed — one sort, no separate
        # scored/unscored split needed since every player now gets a real
        # (if sometimes 0) score.
        def sort_key(p):
            group, primary, efficiency_ratio, attendance = _release_rank_key({**p, "category": category}, users_map)
            name = users_map.get(p["user_id"], {}).get("name", "")
            return (-group, -primary, -efficiency_ratio, -attendance, name)
        return sorted(group, key=sort_key)

    normal = ordered([p for p in candidates if not p.get("deprioritized")])
    held_back = ordered([p for p in candidates if p.get("deprioritized")])
    return normal + held_back


def build_release_queue(available, start_category, users_map):
    """Every still-available player in the order auto-release will offer
    them: categories cycle from start_category through AUCTION_GROUPS
    (same wrap as _maybe_auto_release_next), each ranked by
    order_category_queue. Pure -- callers pass the players already minus
    whoever is up right now."""
    start_idx = AUCTION_GROUPS.index(start_category) if start_category in AUCTION_GROUPS else 0
    queue = []
    for i in range(len(AUCTION_GROUPS)):
        cat = AUCTION_GROUPS[(start_idx + i) % len(AUCTION_GROUPS)]
        queue += [(cat, p) for p in order_category_queue([p for p in available if p["category"] == cat], cat, users_map)]
    return queue


# Same ranking _release_rank_key/get_next_player_in_category use to decide
# release order WITHIN a live auction, reused here BEFORE one exists — so
# "who's the least-impactful player to hold out of an odd category" and "who
# gets released last in that category anyway" are answered by the identical
# rule, not two different opinions about the same players. Returns every
# voter_id in the category, best-ranked first; the caller wanting a holdout
# suggestion just takes the last one.
def _order_voters_by_release_rank(voter_ids, category, users_map):
    def sort_key(uid):
        group, primary, efficiency_ratio, attendance = _release_rank_key({"category": category, "user_id": uid}, users_map)
        name = users_map.get(uid, {}).get("name", "")
        return (-group, -primary, -efficiency_ratio, -attendance, name)
    return sorted(voter_ids, key=sort_key)


def _next_release_candidate(auction, category, users_map):
    """Mongo-querying wrapper around get_next_player_in_category — admin only
    ever chooses the category, never the specific player, so there's no room
    for admin to favor either captain by release order."""
    candidates = list(mongo.db.auction_players.find({
        "auction_id": str(auction["_id"]), "category": category, "status": "available",
    }))
    return get_next_player_in_category(candidates, category, users_map)


def _users_map_for_auction(auction):
    user_ids = {p["user_id"] for p in mongo.db.auction_players.find({"auction_id": str(auction["_id"])})}
    return {str(u["_id"]): u for u in mongo.db.users.find({"_id": {"$in": [ObjectId(i) for i in user_ids]}})}


def _claim_release(auction, category, player, users_map):
    """Atomically claims the right to put `player` up for bidding -- a Mongo
    compare-and-swap on current_player_id still being None, not a
    check-then-write. gunicorn runs multiple real worker processes for this
    app (see gunicorn.conf.py), so two requests racing to release the next
    player -- e.g. a captain's drop finishing right as the GET-poll safety
    net below also tries to advance -- is a real, reachable condition, not
    just a theoretical one. Returns True only if THIS call won the claim;
    the release-order log is only written by the winner, so a race can
    never produce two log entries or two claimed players for one release."""
    released_at = utcnow()
    result = mongo.db.auctions.update_one(
        {"_id": auction["_id"], "current_player_id": None},
        {"$set": {
            "current_player_id": str(player["_id"]),
            "current_player_released_at": released_at,
            "auto_release_category": category,
        }},
    )
    if result.matched_count == 0:
        return False
    user = users_map.get(player["user_id"], {})
    mongo.db.auction_release_log.insert_one({
        "auction_id": str(auction["_id"]),
        "category": category,
        "player_id": str(player["_id"]),
        "player_name": user.get("name", "?"),
        "released_at": released_at,
    })
    return True


STALE_CURRENT_PLAYER_GRACE_SECONDS = 5


def _clear_stale_current_player(auction):
    """Safety net: the player marked as "up for bidding" must still be
    "available". If he has already gone to a captain (sold, free-picked, or
    swept up by the leftover award), nobody can bid on him and -- because
    auto-release waits for current_player_id to clear -- the whole auction
    would sit on him forever. That is exactly what stalled the live auction
    on 2026-10-09: a poll from the other gunicorn worker released the last
    player of a category in the few milliseconds between a sale clearing
    current_player_id and the leftover award giving that same player away.
    Compare-and-swap on the exact player id, so this can never clear a
    different, genuinely live player. Returns the auction as it now stands."""
    player_id = auction.get("current_player_id")
    if not player_id:
        return auction
    player = _player_doc(str(auction["_id"]), player_id)
    if player and player["status"] == "available":
        return auction
    # A sale deliberately keeps current_player_id on the sold player for the
    # few milliseconds it takes to hand over the category's leftovers (see
    # _drop_core) -- that is a lock, not a stall, so leave it alone.
    sold_at = player.get("sold_at") if player else None
    if sold_at and utcnow() - sold_at < timedelta(seconds=STALE_CURRENT_PLAYER_GRACE_SECONDS):
        return auction
    mongo.db.auctions.update_one(
        {"_id": auction["_id"], "current_player_id": player_id},
        {"$set": {"current_player_id": None}},
    )
    logger.warning("auction %s: cleared stale current player %s (status=%s)",
                   auction["_id"], player_id, player["status"] if player else "missing")
    return _auction_or_404(str(auction["_id"]))


def _maybe_auto_release_next(auction_id):
    """Self-fetching and fully guarded -- safe to call unconditionally from
    anywhere a release might need to advance (tail of drop_player, tail of
    free_pick, lazily from get_auction). No-ops unless the auction is still
    active, not paused, and has no current player.

    Admin's only manual step is clicking Start -- even the very first player
    releases itself automatically (start_auction calls this immediately
    after setting the auction active). Everything from there is automatic,
    including moving on to the next CATEGORY once the current one runs out,
    not just the next player within it. The category sequence itself is
    fixed (AUCTION_GROUPS order), always starting at AUCTION_GROUPS[0] now
    that start_auction sets it rather than admin's own choice -- but this
    still cycles/wraps from whatever auto_release_category currently holds
    (not hardcoded to index 0 in the loop itself), so a manual "Release
    Next" override on a different category while paused, or any other
    future path that sets a non-default starting category, still works
    correctly too. Once every
    category is exhausted, auto_release_category clears and this becomes a
    no-op for the rest of the auction's life (is_complete takes over from
    there). A player who's the sole survivor in his category after both
    captains passed (deprioritized, see drop_player) gets auto re-offered
    here too -- that's intentional, not a bug; it still needs both captains
    to act again before it resolves, same as today, just without the extra
    admin click."""
    auction = _auction_or_404(auction_id)
    if not auction or auction["status"] != "active" or auction.get("is_paused"):
        return
    auction = _clear_stale_current_player(auction)
    if not auction or auction.get("current_player_id"):
        return
    category = auction.get("auto_release_category")
    if not category:
        return
    users_map = _users_map_for_auction(auction)

    start_idx = AUCTION_GROUPS.index(category) if category in AUCTION_GROUPS else 0
    for i in range(len(AUCTION_GROUPS)):
        cat = AUCTION_GROUPS[(start_idx + i) % len(AUCTION_GROUPS)]
        player = _next_release_candidate(auction, cat, users_map)
        if player:
            _claim_release(auction, cat, player, users_map)
            return

    # Every category exhausted -- nothing left for auto-release to do.
    mongo.db.auctions.update_one(
        {"_id": auction["_id"], "current_player_id": None},
        {"$set": {"auto_release_category": None}},
    )


def _distribute_remaining_players_evenly(auction):
    """Splits every still-'available' player free, alternating so both captains
    end up even per group — whoever has fewer in that specific group so far
    gets the next one (captain_a wins ties). Shared by the 25-minute session
    timeout and admin's manual Force Close: an active auction ending early for
    either reason should resolve the same way, not silently orphan whoever
    hadn't come up yet at status 'available' forever."""
    now = utcnow()
    for group in AUCTION_GROUPS:
        remaining = list(mongo.db.auction_players.find({
            "auction_id": str(auction["_id"]), "category": group, "status": "available",
        }))
        for p in remaining:
            a_count, _ = _captain_counts(auction, auction["captain_a_id"], group)
            b_count, _ = _captain_counts(auction, auction["captain_b_id"], group)
            target = auction["captain_a_id"] if a_count <= b_count else auction["captain_b_id"]
            mongo.db.auction_players.update_one(
                {"_id": p["_id"]},
                {"$set": {"status": "free_assigned", "sold_to": target,
                          "sold_price": 0, "assigned_via": "leftover_free", "sold_at": now}},
            )
            mongo.db.auction_bids.insert_one({
                "auction_id": str(auction["_id"]), "player_id": str(p["_id"]),
                "captain_id": target, "action": "leftover_free", "amount": 0,
                "created_at": now,
            })


def _close_linked_window_on_completion(auction):
    """Once a real (non-test) auction reaches "completed", its voting window
    must never again read as merely "open" -- without this, a window whose
    closes_at still spans the rest of the weekend keeps showing an "OPEN"
    badge indefinitely after the auction it was for has already finished,
    which is exactly what happened live twice before this existed (see
    RUNBOOKS-equivalent memory). Practice/test auctions have no window_id at
    all, so this naturally no-ops for them without an explicit is_test check
    being strictly required -- checked anyway for clarity. Idempotent via
    closed_early, safe to call unconditionally every time an auction
    completes, including the "cancelled before it ever started" path through
    close_auction() -- create_auction()'s own one-auction-per-window check
    already blocks reusing this window regardless, so closing it here too is
    just keeping the displayed status consistent with that reality, not an
    extra restriction on top of it."""
    if auction.get("is_test") or not auction.get("window_id"):
        return
    window = mongo.db.voting_windows.find_one({"_id": ObjectId(auction["window_id"])})
    if not window or window.get("closed_early"):
        return
    mongo.db.voting_windows.update_one(
        {"_id": window["_id"]},
        {"$set": {"closes_at": utcnow(), "closed_early": True}},
    )


def _apply_timeout_fallback(auction):
    """Once the session's 25-minute cap passes, any group that never got fully
    resolved through bidding gets its remaining players split free."""
    now = utcnow()
    if auction["status"] != "active" or not auction.get("ends_at") or now <= auction["ends_at"]:
        return
    _distribute_remaining_players_evenly(auction)
    mongo.db.auctions.update_one(
        {"_id": auction["_id"]},
        {"$set": {"status": "completed", "current_player_id": None}},
    )
    _close_linked_window_on_completion(auction)


def _maybe_timeout_current_player(auction):
    """If the player currently up for bidding has sat idle for
    PLAYER_RELEASE_TIMEOUT_SECONDS with NEITHER captain placing a single bid
    NOR a single drop, auto-drop them -- same end state as an explicit mutual
    pass in _drop_core (stays "available", deprioritized: True, held to the
    bottom of their category's queue by _next_release_candidate), and the
    auction moves straight on to the next player. Checked lazily from
    get_auction, same pattern as _apply_timeout_fallback right above and
    _maybe_auto_release_next below -- no background scheduler needed, since
    both captains' clients are already polling this endpoint every few
    seconds in practice.

    Deliberately narrower than "hasn't sold yet": this only fires when
    NEITHER captain has taken ANY action (no bid, no drop) since this exact
    release. A single captain dropping while the other stays silent is a
    different, already-handled case (see _drop_core) and is left alone here
    -- it still waits on the second captain or admin, same as before this
    existed.

    Compare-and-swap on current_player_id AND current_player_released_at
    together, not a plain check-then-write -- same reasoning as
    _claim_release's docstring above: gunicorn runs multiple real worker
    processes, so this lazy check racing a captain's genuine last-second bid
    or drop is a real, reachable condition. Matching released_at too (not
    just current_player_id) guards against a stale call reaching in after
    the timed-out player has already been re-released as someone else's turn.
    """
    if auction["status"] != "active" or auction.get("is_paused"):
        return
    player_id = auction.get("current_player_id")
    released_at = auction.get("current_player_released_at")
    if not player_id or not released_at:
        return
    timeout = auction.get("release_timeout_seconds") or PLAYER_RELEASE_TIMEOUT_SECONDS
    if utcnow() - released_at < timedelta(seconds=timeout):
        return

    any_activity = mongo.db.auction_bids.find_one({
        "auction_id": str(auction["_id"]), "player_id": player_id,
        "created_at": {"$gte": released_at},
    })
    if any_activity:
        return

    result = mongo.db.auctions.update_one(
        {"_id": auction["_id"], "current_player_id": player_id,
         "current_player_released_at": released_at},
        {"$set": {"current_player_id": None}},
    )
    if result.matched_count == 0:
        return  # lost the race -- a bid/drop (or another poll) already resolved this player

    mongo.db.auction_players.update_one(
        {"_id": ObjectId(player_id)}, {"$set": {"deprioritized": True}},
    )
    mongo.db.auction_bids.insert_one({
        "auction_id": str(auction["_id"]), "player_id": player_id,
        "captain_id": None, "action": "timeout_drop", "amount": None,
        "created_at": utcnow(),
    })
    _record_event(str(auction["_id"]), "unsold", player_id)
    _maybe_auto_release_next(str(auction["_id"]))


# ── Admin: setup + control ──────────────────────────────────────────────────────

def _norm_team(name):
    return " ".join((name or "").split()).casefold()


def match_captains(slot):
    """The two captains playing this match as captains: the captain admin
    picked for each team on the Tournament page, otherwise found by matching
    each side's team name to an active captain's team_name (case and spacing
    ignored). A side is skipped when no captain, or more than one, claims it —
    a guess could wrongly pull a real player out of the pool. Captains run
    the draft and are never auctioned, so they must not count toward any
    category before admin has formally picked Captain A/B."""
    found = []
    for side, id_field in (("team_a_name", "team_a_id"), ("team_b_name", "team_b_id")):
        # The captain admin picked for the team on the Tournament page wins.
        team_oid = (slot or {}).get(id_field)
        team = mongo.db.tournament_teams.find_one({"_id": ObjectId(team_oid)}) if team_oid and ObjectId.is_valid(team_oid) else None
        if team and team.get("captain_id") and ObjectId.is_valid(team["captain_id"]):
            captain = mongo.db.users.find_one({"_id": ObjectId(team["captain_id"]), "is_active": True}, {"name": 1})
            if captain:
                found.append({"id": str(captain["_id"]), "name": captain["name"], "team_name": slot[side]})
                continue
        name = _norm_team((slot or {}).get(side))
        if not name:
            continue
        hits = [u for u in mongo.db.users.find({"role": "captain", "is_active": True, "team_name": {"$exists": True}},
                                               {"name": 1, "team_name": 1})
                if _norm_team(u.get("team_name")) == name]
        if len(hits) == 1:
            found.append({"id": str(hits[0]["_id"]), "name": hits[0]["name"], "team_name": slot[side]})
    return found


def captains_for(slot, window):
    """Who captains this match: the two an admin chose for it, otherwise the
    captains its teams point to (match_captains)."""
    chosen = plan_for(window)["captains"]
    users = {str(u["_id"]): u for u in mongo.db.users.find(
        {"_id": {"$in": [ObjectId(c) for c in chosen]}, "role": "captain", "is_active": True}, {"name": 1, "team_name": 1})} if chosen else {}
    if len(users) == 2:
        sides = ("team_a_name", "team_b_name")
        return [{"id": c, "name": users[c]["name"], "team_name": (slot or {}).get(s) or users[c].get("team_name") or ""}
                for c, s in zip(chosen, sides)]
    return match_captains(slot)


# Read-only counterpart to create_auction()'s parity check — lets admin see
# (and fix) an odd-category pool BEFORE hitting the 400 from a real create
# attempt, instead of finding out by trial and error. Mirrors create_auction's
# own voter-pool derivation exactly (same slot/window/captain-exclusion
# logic) so the suggestion here is guaranteed consistent with what an actual
# create_auction call would see for the same inputs.
@auction_bp.route("/admin/auction/preview", methods=["GET"])
@auction_admin_required
def preview_auction_pool():
    slot_id = request.args.get("slot_id")
    captain_a_id = request.args.get("captain_a_id")
    captain_b_id = request.args.get("captain_b_id")
    if not slot_id:
        return jsonify({"error": "slot_id is required"}), 400

    window = _get_active_window(slot_id)
    if not window:
        return jsonify({"error": "No active voting window for this slot"}), 400
    if window.get("auction_mode") == "offline":
        return jsonify({"error": "This match's auction was done offline — undo that first to run a live auction"}), 409

    # Before admin has picked Captain A/B, leave out the match's own captains
    # (by team name) so the category counts already match the real pool.
    captains = []
    if not captain_a_id and not captain_b_id:
        captains = captains_for(mongo.db.match_slots.find_one({"_id": ObjectId(slot_id)}), window)
    excluded_captains = {cid for cid in (captain_a_id, captain_b_id) if cid} | {c["id"] for c in captains}
    available_votes = list(mongo.db.votes.find({
        "slot_id": slot_id, "window_id": str(window["_id"]), "availability": "available",
    }))
    voter_ids = [v["captain_id"] for v in available_votes if v["captain_id"] not in excluded_captains]
    voters = list(mongo.db.users.find({"_id": {"$in": [ObjectId(i) for i in voter_ids]}}))
    users_map = {str(v["_id"]): v for v in voters}

    # This match's own group changes and sit-outs (services/auction_plan.py).
    plan = plan_for(window)
    by_group = {g: [] for g in AUCTION_GROUPS}
    missing_category, sitting_out = [], []
    for v in voters:
        if str(v["_id"]) in plan["sit_out"]:
            sitting_out.append({"user_id": str(v["_id"]), "name": v["name"]})
            continue
        cat = effective_category(v, plan)
        if not cat:
            missing_category.append({"user_id": str(v["_id"]), "name": v["name"]})
            continue
        by_group[cat].append(str(v["_id"]))

    groups = []
    for g in AUCTION_GROUPS:
        ids = by_group[g]
        is_odd = len(ids) % 2 != 0
        ranked = _order_voters_by_release_rank(ids, g, users_map) if is_odd else []
        groups.append({
            "category": g,
            "count": len(ids),
            "is_balanced": not is_odd,
            # Worst-ranked (last released) voter in the category — the same
            # player who'd be released dead last anyway, so sitting them out
            # this week costs the least. Every candidate is included (not
            # just the top suggestion) so admin can pick someone else instead.
            "suggested_holdout_id": ranked[-1] if ranked else None,
            "players": [{"user_id": uid, "name": users_map[uid]["name"]} for uid in ids],
        })

    return jsonify({
        "total_voters": len(voters),
        "captains_excluded": captains,
        "missing_category": missing_category,
        "sitting_out": sitting_out,
        "groups": groups,
        "is_balanced": all(g["is_balanced"] for g in groups),
    })


@auction_bp.route("/admin/auction", methods=["POST"])
@auction_admin_required
def create_auction():
    data = request.get_json(silent=True) or {}
    slot_id = data.get("slot_id")
    captain_a_id = data.get("captain_a_id")
    captain_b_id = data.get("captain_b_id")
    # Optional — the "hold this player out this week" fix an admin picks after
    # seeing GET .../preview's suggestions. Silently intersected against the
    # real voter pool below rather than trusted outright, so a stale/bogus id
    # can never do anything beyond just not matching anyone.
    holdout_ids = set(data.get("exclude_voter_ids") or [])

    if not slot_id or not captain_a_id or not captain_b_id:
        return jsonify({"error": "slot_id, captain_a_id and captain_b_id are required"}), 400
    if captain_a_id == captain_b_id:
        return jsonify({"error": "captain_a_id and captain_b_id must be different"}), 400

    # Any admin may run any auction — including one where they're a captain
    # (the user's call: no conflict-of-interest block, no duty confirmation).

    slot = mongo.db.match_slots.find_one({"_id": ObjectId(slot_id)})
    if not slot:
        return jsonify({"error": "Slot not found"}), 404
    window = _get_active_window(slot_id)
    if not window:
        return jsonify({"error": "No active voting window for this slot"}), 400
    if window.get("is_cancelled"):
        return jsonify({"error": "This match's voting window was cancelled — pick a different slot"}), 400
    if window.get("auction_mode") == "offline":
        return jsonify({"error": "This match's auction was done offline — undo that first to run a live auction"}), 409

    # One auction per window, no matter its status — a completed auction's
    # results shouldn't be silently supersedable by clicking Create Auction
    # again, and a pending/active one already owns this window's draft.
    existing_auction = mongo.db.auctions.find_one({"window_id": str(window["_id"])})
    if existing_auction:
        return jsonify({
            "error": f"An auction already exists for this window (status: {existing_auction['status']}) — "
                     f"nothing else can be created for it"
        }), 400

    plan = plan_for(window)
    holdout_ids |= set(plan["sit_out"])

    available_votes = list(mongo.db.votes.find({
        "slot_id": slot_id, "window_id": str(window["_id"]), "availability": "available",
    }))
    if not available_votes:
        return jsonify({"error": "No one has voted available for this slot yet"}), 400

    # Captain A/B are whoever is running the draft — not required to be in the
    # player pool themselves, so any active captain in the system is eligible,
    # not just those who happened to vote available for this slot.
    for cid in (captain_a_id, captain_b_id):
        captain_user = mongo.db.users.find_one({"_id": ObjectId(cid), "role": "captain", "is_active": True})
        if not captain_user:
            return jsonify({"error": f"{cid} is not an active captain"}), 400

    # Captains never auction themselves — they run the draft, they're not in the
    # pool being drafted, even if they happened to vote available for this slot.
    # holdout_ids removes admin's chosen sit-outs the same way — both are just
    # "not in this week's pool", the reason why doesn't matter past this line.
    voter_ids = [
        v["captain_id"] for v in available_votes
        if v["captain_id"] not in (captain_a_id, captain_b_id) and v["captain_id"] not in holdout_ids
    ]
    if not voter_ids:
        return jsonify({"error": "No one (other than the two captains) has voted available for this slot"}), 400
    voters = list(mongo.db.users.find({"_id": {"$in": [ObjectId(i) for i in voter_ids]}}))
    missing_category = [v["name"] for v in voters if not effective_category(v, plan)]
    if missing_category:
        return jsonify({
            "error": f"These players need an auction_category set first: {', '.join(missing_category)}"
        }), 400

    counts_by_group = {g: 0 for g in AUCTION_GROUPS}
    for v in voters:
        counts_by_group[effective_category(v, plan)] += 1
    unbalanced = [g for g in AUCTION_GROUPS if counts_by_group[g] % 2 != 0]
    if unbalanced:
        return jsonify({
            "error": f"These groups have an odd number of available players and can't be split evenly: {', '.join(unbalanced)}"
        }), 400

    # It's a cricket match — each side needs at least a playing XI, and (per
    # admin's rule) no more than 14 to keep squads a sane size. Both are
    # driven by the pool size itself, not the 17-point budget, which is
    # unrelated and unchanged either way.
    rules = get_auction_rules()
    if len(voters) < rules["min_pool_size"]:
        return jsonify({
            "error": f"At least {rules['min_pool_size']} players are needed for an auction "
                     f"({rules['min_pool_size'] // 2} per side) — only {len(voters)} voted available"
        }), 400

    per_side_roster_size = sum(count // 2 for count in counts_by_group.values())
    if per_side_roster_size > rules["max_per_side"]:
        return jsonify({
            "error": f"This pool would give each side {per_side_roster_size} players — "
                     f"the max is {rules['max_per_side']} per side"
        }), 400

    auction_doc = {
        "slot_id": slot_id,
        "window_id": str(window["_id"]),
        "captain_a_id": captain_a_id,
        "captain_b_id": captain_b_id,
        "status": "pending",
        "current_player_id": None,
        "auto_release_category": None,
        "is_paused": False,
        "is_test": False,
        "captain_a_joined_at": None,
        "captain_b_joined_at": None,
        "started_at": None,
        "ends_at": None,
        "target_roster_size": TARGET_ROSTER_SIZE,
        "points_budget": get_auction_rules()["points_budget"],
        "starting_price": get_auction_rules()["starting_price"],
        "created_at": utcnow(),
    }
    result = mongo.db.auctions.insert_one(auction_doc)
    auction_id = str(result.inserted_id)

    for v in voters:
        mongo.db.auction_players.insert_one({
            "auction_id": auction_id,
            "user_id": str(v["_id"]),
            "category": effective_category(v, plan),
            "status": "available",
            "sold_to": None,
            "sold_price": None,
            "assigned_via": None,
            "deprioritized": False,
        })

    return jsonify({
        "message": "Auction created",
        "auction_id": auction_id,
        "group_counts": counts_by_group,
    }), 201


# Practice run of the live-auction UI so captains can rehearse bidding/dropping/
# free-picking before the real thing — reuses every other auction route
# unmodified (start/release/bid/drop/free-pick/pause/resume/close/get all
# operate purely on auction_id, never re-deriving from votes/match_slots), so
# only creation needs its own path. Deliberately skips every real-vote/window/
# parity/pool-size/category gate in create_auction() above: admin just picks
# whoever they want for a quick rehearsal. slot_id/window_id are left None
# (safe — read only inside create_auction itself). is_test:True no longer
# hides this from my_active_auction() — captains get the same "Join Auction"
# navbar badge for a rehearsal as for a real auction, deliberately, so they
# practice the exact discovery flow they'll use live.
@auction_bp.route("/admin/auction/practice", methods=["POST"])
@auction_admin_required
def create_practice_auction():
    data = request.get_json(silent=True) or {}
    captain_a_id = data.get("captain_a_id")
    captain_b_id = data.get("captain_b_id")
    player_ids = list(dict.fromkeys(data.get("player_ids") or []))  # dedupe, keep order

    if not captain_a_id or not captain_b_id:
        return jsonify({"error": "captain_a_id and captain_b_id are required"}), 400
    if captain_a_id == captain_b_id:
        return jsonify({"error": "captain_a_id and captain_b_id must be different"}), 400

    for cid in (captain_a_id, captain_b_id):
        captain_user = mongo.db.users.find_one({"_id": ObjectId(cid), "role": "captain", "is_active": True})
        if not captain_user:
            return jsonify({"error": f"{cid} is not an active captain"}), 400

    if len(player_ids) < 2:
        return jsonify({"error": "Pick at least 2 players for a practice auction"}), 400
    if any(pid in (captain_a_id, captain_b_id) for pid in player_ids):
        return jsonify({"error": "The two captains can't also be players in their own practice auction"}), 400

    players = list(mongo.db.users.find({"_id": {"$in": [ObjectId(pid) for pid in player_ids]}, "is_active": True}))
    found_ids = {str(p["_id"]) for p in players}
    missing = [pid for pid in player_ids if pid not in found_ids]
    if missing:
        return jsonify({"error": f"These player ids weren't found or aren't active: {', '.join(missing)}"}), 400

    auction_doc = {
        "slot_id": None,
        "window_id": None,
        "captain_a_id": captain_a_id,
        "captain_b_id": captain_b_id,
        "status": "pending",
        "current_player_id": None,
        "auto_release_category": None,
        "is_paused": False,
        "is_test": True,
        "captain_a_joined_at": None,
        "captain_b_joined_at": None,
        "started_at": None,
        "ends_at": None,
        "target_roster_size": TARGET_ROSTER_SIZE,
        "points_budget": get_auction_rules()["points_budget"],
        "starting_price": get_auction_rules()["starting_price"],
        "created_at": utcnow(),
    }
    result = mongo.db.auctions.insert_one(auction_doc)
    auction_id = str(result.inserted_id)

    for i, p in enumerate(players):
        # Real players usually already have an auction_category; anyone who
        # doesn't (fine for a quick rehearsal) gets round-robined across the
        # 4 groups so the category UI still has something sensible to show.
        category = p.get("auction_category") or AUCTION_GROUPS[i % len(AUCTION_GROUPS)]
        mongo.db.auction_players.insert_one({
            "auction_id": auction_id,
            "user_id": str(p["_id"]),
            "category": category,
            "status": "available",
            "sold_to": None,
            "sold_price": None,
            "assigned_via": None,
            "deprioritized": False,
        })

    return jsonify({
        "message": "Practice auction created",
        "auction_id": auction_id,
        "is_test": True,
    }), 201


@auction_bp.route("/admin/auction/<auction_id>/start", methods=["POST"])
@auction_admin_required
def start_auction(auction_id):
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    if auction["status"] != "pending":
        return jsonify({"error": f"Auction is already {auction['status']}"}), 400

    now = utcnow()
    rules = get_auction_rules()
    ends_at = now + timedelta(minutes=rules["session_minutes"])
    mongo.db.auctions.update_one(
        {"_id": auction["_id"]},
        {"$set": {"status": "active", "started_at": now, "ends_at": ends_at,
                  "session_minutes": rules["session_minutes"],
                  "release_timeout_seconds": rules["release_timeout_seconds"],
                  "bid_countdown_seconds": rules["bid_countdown_seconds"],
                   # Always the canonical first category -- admin no longer
                   # picks a starting category by hand (that was the whole
                   # point of the one manual click this replaces), so there's
                   # no "wherever admin started" to preserve here anymore.
                   "auto_release_category": AUCTION_GROUPS[0]}},
    )
    # Release the very first player immediately, in the same request, rather
    # than waiting for the next poll -- admin's one Start click is now the
    # only click needed for the entire auction. _maybe_auto_release_next
    # already handles an empty first category by scanning forward through
    # the rest of AUCTION_GROUPS, so this is safe even if nobody voted into
    # extra_power_allrounder for this particular slot.
    _maybe_auto_release_next(auction_id)

    slot = None
    if auction.get("slot_id"):
        try:
            slot = mongo.db.match_slots.find_one({"_id": ObjectId(auction["slot_id"])})
        except Exception:
            slot = None
    label = f"{slot.get('day', '')} {slot.get('time_of_day', '')}".strip() if slot else "your match"
    captain_ids = [ObjectId(auction["captain_a_id"]), ObjectId(auction["captain_b_id"])]
    notify_event("auction_started", captain_ids, {"label": label})

    return jsonify({"message": "Auction started", "ends_at": format_ist(ends_at), "ends_at_iso": to_iso_utc(ends_at)})


@auction_bp.route("/admin/auction/<auction_id>/release", methods=["POST"])
@auction_admin_required
def release_player(auction_id):
    """Admin picks a CATEGORY only — never a specific player. Which player
    within it comes up next is decided automatically by _next_release_candidate,
    so there's no room for admin to release players in an order that favors
    either captain. This is also what starts (or re-points) that category's
    auto-release chain -- see _maybe_auto_release_next -- so admin only does
    this once per category, not once per player."""
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    if auction["status"] != "active":
        return jsonify({"error": "Auction is not active"}), 400
    if auction.get("current_player_id"):
        return jsonify({"error": "A player is already up for bidding"}), 400

    data = request.get_json(silent=True) or {}
    category = data.get("category")
    if category not in AUCTION_GROUPS:
        return jsonify({"error": f"category must be one of {AUCTION_GROUPS}"}), 400

    users_map = _users_map_for_auction(auction)
    player = _next_release_candidate(auction, category, users_map)
    if not player:
        return jsonify({"error": "No players remaining in this category"}), 400

    if not _claim_release(auction, category, player, users_map):
        return jsonify({"error": "A player is already up for bidding"}), 400

    log_action(get_jwt_identity(), "release", "auction_player", player["_id"],
               new_value={"category": category, "auction_id": auction_id})
    return jsonify({"message": "Player released for bidding", "player_id": str(player["_id"])})


@auction_bp.route("/auction/<auction_id>/release-log", methods=["GET"])
@jwt_required()
def get_release_log(auction_id):
    """View-only, full release-order history for this auction — available
    to both captains, so the fixed rule (see get_next_player_in_category)
    can be verified after the fact from the actual sequence of events, not
    just trusted from the current player's own justification."""
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    refused = _refuse_viewer(auction, get_current_user() or {"_id": None})
    if refused:
        return refused

    entries = list(mongo.db.auction_release_log.find({"auction_id": auction_id}).sort("released_at", 1))
    return jsonify({
        "entries": [{
            "order_index": i + 1,
            "category": e["category"],
            "player_name": e["player_name"],
            "released_at": format_ist(e["released_at"]),
        } for i, e in enumerate(entries)],
    })


@auction_bp.route("/admin/auction/<auction_id>/close", methods=["POST"])
@auction_admin_required
def close_auction(auction_id):
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404

    # An active auction being force-closed early should resolve exactly like a
    # natural timeout would -- split whoever's left evenly -- rather than
    # silently orphaning them at "available" forever. A still-pending auction
    # (admin cancelling before it ever started) has nothing to distribute --
    # nobody's been released yet -- and this would otherwise wrongly hand the
    # entire roster to two captains for an auction that never actually ran.
    if auction["status"] == "active":
        _distribute_remaining_players_evenly(auction)

    mongo.db.auctions.update_one(
        {"_id": auction["_id"]},
        {"$set": {"status": "completed", "current_player_id": None}},
    )
    _close_linked_window_on_completion(auction)
    log_action(get_jwt_identity(), "close", "auction", auction_id,
               old_value={"status": auction["status"]}, new_value={"status": "completed"})
    return jsonify({"message": "Auction closed"})


@auction_bp.route("/admin/auction/<auction_id>/pause", methods=["POST"])
@auction_admin_required
def pause_auction(auction_id):
    """Halts auto-release only -- bidding on whoever's already current_player
    is untouched, since pausing mid-bid would be far more disruptive than
    just holding off on releasing the next one."""
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    mongo.db.auctions.update_one({"_id": auction["_id"]}, {"$set": {"is_paused": True}})
    return jsonify({"message": "Auto-release paused"})


@auction_bp.route("/admin/auction/<auction_id>/resume", methods=["POST"])
@auction_admin_required
def resume_auction(auction_id):
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    mongo.db.auctions.update_one({"_id": auction["_id"]}, {"$set": {"is_paused": False}})
    # Try immediately rather than waiting for the next poll, so admin sees
    # the next player come up right away instead of up to 2.5s later.
    _maybe_auto_release_next(auction_id)
    return jsonify({"message": "Auto-release resumed"})


# ── Discovery: "is there an auction I'm part of right now?" ─────────────────────
# Lets a captain find their auction without needing a manually-shared link/ID —
# the frontend polls this from the navbar for any logged-in captain.

@auction_bp.route("/auction/my-active", methods=["GET"])
@jwt_required()
def my_active_auction():
    user = get_current_user()
    uid = str(user["_id"])
    auction = mongo.db.auctions.find_one({
        "status": {"$in": ["pending", "active"]},
        "$or": [{"captain_a_id": uid}, {"captain_b_id": uid}],
    }, sort=[("created_at", -1)])
    if not auction:
        return jsonify({"auction_id": None})
    return jsonify({"auction_id": str(auction["_id"]), "status": auction["status"]})


# ── Shared live state (admin + the two assigned captains) ───────────────────────

def tick_auction(auction_id):
    """Runs every lazy, time-based rule for an active auction -- the 25-minute
    session cap, the per-player idle timeout, the bid countdown and
    auto-release -- in that order, then returns the auction as it now stands
    (None if it doesn't exist). Called from every GET and, continuously, by
    the live-stream watcher (services/auction_live.py), so the auction keeps
    moving even when nobody is polling. Every step is compare-and-swap
    guarded, so two gunicorn workers ticking at once is safe."""
    auction = _auction_or_404(auction_id)
    if not auction:
        return None
    if auction["status"] == "active":
        _apply_timeout_fallback(auction)
        auction = _auction_or_404(auction_id)  # re-fetch in case the fallback just completed it
        # Order matters: timeout-completion above must always win over the
        # per-player idle timeout, which must in turn win over auto-release
        # advancing within the same request -- and this doubles as the
        # self-healing path for a captain refreshing mid-auction -- if some
        # earlier request's auto-release call got dropped by a network blip,
        # the very next poll from anyone picks it back up.
        if auction["status"] == "active":
            _maybe_timeout_current_player(auction)
            auction = _auction_or_404(auction_id)
        if auction["status"] == "active":
            _maybe_countdown_resolve(auction)
            auction = _auction_or_404(auction_id)
        if auction["status"] == "active":
            _maybe_auto_release_next(auction_id)
            auction = _auction_or_404(auction_id)
    return auction


def audience_for(auction, user):
    """participant (one of the two captains), staff (admins who may run
    auctions), spectator (anyone else, but only once the auction is over:
    the final teams, without points or prices -- see spectator_view) or
    None: a live (pending/active) auction is private to its two captains
    and the auction admins, so everyone else is refused."""
    uid = str(user["_id"])
    if uid in (auction["captain_a_id"], auction["captain_b_id"]):
        return "participant"
    if can_run_auctions(user):
        return "staff"
    if auction.get("status") == "completed" and not auction.get("is_test"):
        return "spectator"
    return None


def _refuse_viewer(auction, user):
    """The 403 for someone audience_for() turns away, or None."""
    if audience_for(auction, user) is None:
        return jsonify({"error": "Only the two captains and the auction admins can see a live auction"}), 403
    return None


def mark_viewer(auction, user):
    """Records the first time each captain's own JWT opens the auction --
    naturally happens the moment they click "Join Auction" and the page
    loads. Set once (never cleared), so admin can see "both captains are
    here" before deciding to hit Start. Also refreshes the viewer's live
    presence (the green "online" dot)."""
    uid = str(user["_id"])
    if uid in (auction["captain_a_id"], auction["captain_b_id"]):
        joined_field = "captain_a_joined_at" if uid == auction["captain_a_id"] else "captain_b_joined_at"
        if not auction.get(joined_field):
            mongo.db.auctions.update_one(
                {"_id": auction["_id"], joined_field: None},
                {"$set": {joined_field: utcnow()}},
            )
            auction[joined_field] = utcnow()
    touch_presence(auction, uid)


@auction_bp.route("/auction/<auction_id>", methods=["GET"])
@jwt_required()
def get_auction(auction_id):
    auction = tick_auction(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    user = get_current_user()
    if not user:
        return jsonify({"error": "Access denied"}), 403
    refused = _refuse_viewer(auction, user)
    if refused:
        return refused
    mark_viewer(auction, user)
    payload = build_auction_payload(auction_id)
    if audience_for(auction, user) == "spectator":
        payload = spectator_view(payload)
    return jsonify(payload)


def _jerseys_for(auction, users_map):
    """{captain_id: jersey colour} from each captain's tournament team (the
    team they captain, else the team with their team name), for the copied
    final teams. Teams of this match first, then the ongoing tournament's."""
    teams = []
    slot = mongo.db.match_slots.find_one({"_id": ObjectId(auction["slot_id"])}) if ObjectId.is_valid(auction.get("slot_id") or "") else None
    ids = [ObjectId(t) for t in ((slot or {}).get("team_a_id"), (slot or {}).get("team_b_id")) if t and ObjectId.is_valid(t)]
    if ids:
        teams = list(mongo.db.tournament_teams.find({"_id": {"$in": ids}}, {"name": 1, "captain_id": 1, "jersey": 1}))
    tour = mongo.db.tournaments.find_one({"status": "active"}, {"_id": 1})
    if tour:
        teams += list(mongo.db.tournament_teams.find({"tournament_id": tour["_id"]}, {"name": 1, "captain_id": 1, "jersey": 1}))
    out = {}
    for cid in (auction["captain_a_id"], auction["captain_b_id"]):
        team_name = (users_map.get(cid, {}).get("team_name") or "").casefold()
        hit = next((t for t in teams if t.get("captain_id") == cid), None) \
            or next((t for t in teams if team_name and t["name"].casefold() == team_name), None)
        out[cid] = (hit or {}).get("jersey") or ""
    return out


def build_auction_payload(auction_id):
    """Everything any screen needs about one auction, as a plain dict. The
    same for both captains and staff; spectators get spectator_view() of it."""
    auction = _auction_or_404(auction_id)
    players = list(mongo.db.auction_players.find({"auction_id": auction_id}))
    players_by_id = {str(p["_id"]): p for p in players}
    # Captains are deliberately excluded from the auctioned pool itself (see
    # create_auction), so their own user records must be fetched separately —
    # otherwise captain_name() falls back to "Unknown" for both of them.
    user_ids = {p["user_id"] for p in players} | {auction["captain_a_id"], auction["captain_b_id"]}
    users_map = {str(u["_id"]): u for u in mongo.db.users.find(
        {"_id": {"$in": [ObjectId(uid) for uid in user_ids]}}
    )}

    def captain_name(captain_id):
        # None is the system-generated "timeout_drop" bid_feed entry (see
        # _maybe_timeout_current_player) -- neither captain acted, so there's
        # no real captain to attribute it to.
        if captain_id is None:
            return "Auto-drop"
        return users_map.get(captain_id, {}).get("name", "Unknown")

    # Once the auction is over, what each captain paid for whom becomes
    # confidential — only the final rosters (names) stay visible. Prices/
    # points are removed from the response entirely, not just hidden in the
    # UI, so they can't be recovered via devtools either.
    reveal_prices = auction["status"] != "completed"
    jerseys = _jerseys_for(auction, users_map)

    def captain_summary(captain_id):
        # Sorted by sold_at (when each pick was actually resolved, whether by
        # bid, leftover-award, or free-pick) so the roster — and anything
        # built from it, like the WhatsApp copy summary — reads in the real
        # order picks happened during the live auction, not Mongo's arbitrary
        # insertion order from when auction_players was first seeded at
        # create_auction time. Auctions completed before this field existed
        # have no sold_at on their players; those just keep insertion order
        # (datetime.min sorts them first, stably, instead of erroring).
        roster = sorted(
            (p for p in players if p.get("sold_to") == captain_id),
            key=lambda p: p.get("sold_at") or datetime.min,
        )
        points_remaining = _captain_points_remaining(auction, captain_id)
        by_group = {g: 0 for g in AUCTION_GROUPS}
        for p in roster:
            by_group[p["category"]] += 1
        return {
            "captain_id": captain_id,
            "name": captain_name(captain_id),
            "team_name": users_map.get(captain_id, {}).get("team_name", ""),
            "jersey": jerseys.get(captain_id, ""),
            "points_remaining": points_remaining if reveal_prices else None,
            "is_drained": (points_remaining <= 0) if reveal_prices else None,
            "roster_count": len(roster),
            "roster": [{
                "user_id": p["user_id"], "name": users_map.get(p["user_id"], {}).get("name", "?"),
                "category": p["category"],
                "price": p.get("sold_price") if reveal_prices else None,
                "assigned_via": p.get("assigned_via") if reveal_prices else None,
            } for p in roster],
            "group_counts": by_group,
        }

    group_quotas = {g: _group_quota(auction, g) for g in AUCTION_GROUPS}

    current_player = None
    if auction.get("current_player_id"):
        cp = players_by_id.get(auction["current_player_id"])
        if cp:
            last_bid = mongo.db.auction_bids.find_one(
                {"auction_id": auction_id, "player_id": auction["current_player_id"], "action": "bid"},
                sort=[("created_at", -1)],
            )
            user = users_map.get(cp["user_id"], {})

            # Player Insights — auto-populated from data that already exists
            # (Manage Players' stats fields, the same next-match vote data
            # the Players dashboard tag uses), never manually entered per
            # release. "Team history" has no real equivalent in this data
            # model (teams are freshly drafted each auction, not persistent
            # across seasons) — attendance is the closest real substitute.
            next_slot, next_avail_map = next_match_context()
            insights = {
                "role": user.get("role"),
                "team_name": user.get("team_name") or None,
                "batting_average": user.get("batting_average"),
                "strike_rate": user.get("strike_rate"),
                "bowling_average": user.get("bowling_average"),
                "economy": user.get("economy"),
                "matches_present": user.get("matches_present"),
                "total_matches": user.get("total_matches"),
                "attendance_percentage": user.get("attendance_percentage"),
                "next_match_available": next_avail_map.get(cp["user_id"], False),
                "next_match_label": next_match_label(next_slot),
            }

            # Release order justification — every number here is a live
            # count, not a pre-generated slot, since admin still chooses
            # which CATEGORY to release from at each click (see
            # release_player's docstring). "index"/"category_index" already
            # include the current release itself, since its log entry was
            # written synchronously in release_player before this endpoint
            # can ever be polled for it.
            release_order = {
                "category": cp["category"],
                "index": mongo.db.auction_release_log.count_documents({"auction_id": auction_id}),
                "of_total": mongo.db.auction_players.count_documents({"auction_id": auction_id}),
                "category_index": mongo.db.auction_release_log.count_documents(
                    {"auction_id": auction_id, "category": cp["category"]}
                ),
                "category_of_total": mongo.db.auction_players.count_documents(
                    {"auction_id": auction_id, "category": cp["category"]}
                ),
                "why": _release_rank_description({"user_id": cp["user_id"], "category": cp["category"]}, users_map),
            }

            current_player = {
                "id": str(cp["_id"]), "user_id": cp["user_id"],
                "name": user.get("name", "?"),
                "category": cp["category"],
                # Lets the frontend show "Re-offering X — both captains
                # passed" instead of a plain release, so a sole-survivor
                # auto-re-release (see _maybe_auto_release_next) reads as
                # expected behavior rather than a bug.
                "deprioritized": cp.get("deprioritized", False),
                "current_high_bid": last_bid["amount"] if last_bid else auction["starting_price"],
                "current_high_bidder": captain_name(last_bid["captain_id"]) if last_bid else None,
                "insights": insights,
                "release_order": release_order,
            }

    # The bid history is just as confidential as the final prices once the
    # auction's over — it's the same information (who paid what), just in log
    # form instead of a roster line, so it's withheld the same way.
    bid_feed = []
    if reveal_prices:
        bids = list(mongo.db.auction_bids.find({"auction_id": auction_id}).sort("created_at", -1).limit(50))
        bids.reverse()
        bid_feed = [{
            "captain_name": captain_name(b["captain_id"]),
            "action": b["action"],
            "amount": b.get("amount"),
            "auto": b.get("auto", False),
            # Lets the bid screen show the back-and-forth on the player up now.
            "player_id": b.get("player_id"),
            "player_name": users_map.get(players_by_id.get(b["player_id"], {}).get("user_id", ""), {}).get("name", "?"),
            "created_at": format_ist(b["created_at"]),
        } for b in bids]

    # Chat is deliberately NOT gated behind reveal_prices -- it's just Q&A
    # between whoever's in the room, not confidential bid/price data, so it
    # stays visible on the completed auction's page too. Capped at 200 --
    # plenty for a single 25-minute session, and bounds how much this query
    # can ever grow to.
    chat_messages = list(
        mongo.db.auction_chat.find({"auction_id": auction_id}).sort("created_at", 1).limit(200)
    )
    chat_feed = [{
        "sender_id": m["sender_id"],
        "sender_name": m["sender_name"],
        "sender_role": m["sender_role"],
        "message": m["message"],
        "created_at": format_ist(m["created_at"]),
    } for m in chat_messages]

    # Deprioritized (both captains passed at base price) sort to the end so
    # admin's release dropdown naturally offers everyone else in the category
    # first — they're still releasable any time, just not the default pick.
    available_players = sorted(
        (
            {
                "id": str(p["_id"]), "user_id": p["user_id"],
                "name": users_map.get(p["user_id"], {}).get("name", "?"), "category": p["category"],
                "deprioritized": p.get("deprioritized", False),
            } for p in players if p["status"] == "available"
        ),
        key=lambda p: p["deprioritized"],
    )

    # Purely computed, not a stored flag: players only ever leave
    # "available" (sold/free_assigned/deprioritized-but-still-available
    # doesn't count as leaving), never return to it, so this is monotonic --
    # once true for an active auction it stays true. That's what makes it
    # safe for admin, both captains, and every poll of any of them to read
    # independently with no risk of a "who saw it first" race, unlike a
    # write-on-first-observation flag would have.
    is_complete = auction["status"] == "active" and len(available_players) == 0

    # "Coming up" preview for both captains and admin: the exact order
    # auto-release will offer the rest of the pool (see build_release_queue).
    # Only reorders when both captains pass on someone at base price
    # (deprioritized -> end of their category), which the UI explains.
    upcoming = []
    if auction["status"] in ("pending", "active"):
        start_cat = auction.get("auto_release_category") if auction["status"] == "active" else AUCTION_GROUPS[0]
        if auction["status"] == "pending" or start_cat:
            waiting = [p for p in players if p["status"] == "available" and str(p["_id"]) != auction.get("current_player_id")]
            for pos, (cat, p) in enumerate(build_release_queue(waiting, start_cat, users_map), start=1):
                u = users_map.get(p["user_id"], {})
                upcoming.append({
                    "position": pos, "id": str(p["_id"]), "user_id": p["user_id"],
                    "name": u.get("name", "?"), "category": cat,
                    "deprioritized": p.get("deprioritized", False),
                    "batting_average": u.get("batting_average"), "strike_rate": u.get("strike_rate"),
                    "bowling_average": u.get("bowling_average"), "economy": u.get("economy"),
                    "attendance_percentage": u.get("attendance_percentage"),
                })

    # Last few players resolved, newest first, for the TV's "just sold" strip.
    # Names and teams only (no prices), so it's safe for spectators as is.
    recent_sales = []
    for p in sorted((p for p in players if p.get("sold_to") and p.get("sold_at")),
                    key=lambda p: p["sold_at"], reverse=True)[:5]:
        recent_sales.append({
            "name": users_map.get(p["user_id"], {}).get("name", "?"),
            "category": p["category"],
            "to_name": captain_name(p["sold_to"]),
            "to_team": users_map.get(p["sold_to"], {}).get("team_name", ""),
        })

    return {
        "id": auction_id,
        "status": auction["status"],
        "is_test": auction.get("is_test", False),
        "match_label": _auction_match_label(auction),
        "ends_at": format_ist(auction["ends_at"]) if auction.get("ends_at") else None,
        "ends_at_iso": to_iso_utc(auction.get("ends_at")),
        "points_budget": auction["points_budget"],
        "starting_price": auction["starting_price"],
        "session_minutes": auction.get("session_minutes") or get_auction_rules()["session_minutes"],
        "release_timeout_seconds": auction.get("release_timeout_seconds") or get_auction_rules()["release_timeout_seconds"],
        "group_quotas": group_quotas,
        "current_player": current_player,
        "available_players": available_players,
        "upcoming": upcoming,
        "captain_a": captain_summary(auction["captain_a_id"]),
        "captain_b": captain_summary(auction["captain_b_id"]),
        "bid_feed": bid_feed,
        "recent_sales": recent_sales,
        "chat_feed": chat_feed,
        "auto_release_category": auction.get("auto_release_category"),
        "is_paused": auction.get("is_paused", False),
        "is_complete": is_complete,
        "captain_a_joined": bool(auction.get("captain_a_joined_at")),
        "captain_b_joined": bool(auction.get("captain_b_joined_at")),
        "bid_countdown_seconds": auction.get("bid_countdown_seconds", 0),
        "countdown": _countdown_for(auction),
        "last_event": _last_event_view(auction, users_map, reveal_prices),
        "presence": _presence_for(auction),
        "reactions": _recent_reactions(auction_id),
        "summary": _auction_summary(auction, players, users_map) if auction["status"] == "completed" else None,
        "server_now_iso": to_iso_utc(utcnow()),
    }


# ── Captain actions ───────────────────────────────────────────────────────────────

def _bid_core(auction, auction_id, captain_id, amount):
    """Shared by the captain's own bid endpoint and admin's proxy-bid endpoint
    below -- every rule (increments, base price, remaining points, quota) lives
    here exactly once, so a captain bidding for themselves and admin recording
    a bid on their behalf can never enforce the rules differently."""
    if not auction.get("current_player_id"):
        return {"error": "No player is currently up for bidding"}, 400

    if round(amount * 2) != amount * 2:
        return {"error": "Bids must be in increments of 0.5"}, 400

    player = _player_doc(auction_id, auction["current_player_id"])
    if not player or player["status"] != "available":
        return {"error": "This player is no longer available"}, 400

    # Every bid = 8.5 base + extra (0-17). The base is never drawn from the
    # purse, so a captain with 0 points left can still open (or take) a
    # player at exactly the base price — the "no points left" case only
    # actually bites once extra > 0, checked below via remaining_points.
    remaining_points = _captain_points_remaining(auction, captain_id)

    last_bid = mongo.db.auction_bids.find_one(
        {"auction_id": auction_id, "player_id": auction["current_player_id"], "action": "bid"},
        sort=[("created_at", -1)],
    )
    if last_bid:
        if last_bid["captain_id"] == captain_id:
            return {"error": "You already have the highest bid"}, 400
        if amount <= last_bid["amount"]:
            return {"error": f"Bid must be higher than the current bid of {last_bid['amount']}"}, 400
    else:
        # The opening bid on a fresh player can be the base price itself —
        # a captain can claim a player at 8.5 with no extra if the other
        # captain doesn't outbid them.
        min_total = auction["starting_price"]
        if amount < min_total:
            return {"error": f"Bid must be at least the {min_total} base price"}, 400

    extra = round(amount - auction["starting_price"], 1)
    if extra > remaining_points:
        return {
            "error": f"That bid needs {extra} extra points on top of the {auction['starting_price']} base, "
                     f"but you only have {remaining_points} remaining"
        }, 400

    quota = _group_quota(auction, player["category"])
    count, _ = _captain_counts(auction, captain_id, player["category"])
    if count >= quota:
        return {"error": "That captain has already filled their quota for this category"}, 400

    mongo.db.auction_bids.insert_one({
        "auction_id": auction_id, "player_id": auction["current_player_id"],
        "captain_id": captain_id, "action": "bid", "amount": amount,
        "created_at": utcnow(),
    })
    return {"message": "Bid placed", "amount": amount}, 200


@auction_bp.route("/auction/<auction_id>/bid", methods=["POST"])
@captain_required
# Generous on purpose -- a real bidding war between two captains can mean
# several rapid clicks in a row, and this should never be the thing that
# gets in the way of that. Just a backstop against a scripted flood, not a
# tight limit; keyed on IP (the Limiter's default) rather than captain
# identity to sidestep JWT-context-timing questions entirely.
@limiter.limit("60 per minute")
def place_bid(auction_id):
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    if auction["status"] != "active":
        return jsonify({"error": "Auction is not active"}), 400

    user = get_current_user()
    captain_id = str(user["_id"])
    if captain_id not in (auction["captain_a_id"], auction["captain_b_id"]):
        return jsonify({"error": "Only the two assigned captains can bid in this auction"}), 403

    data = request.get_json(silent=True) or {}
    try:
        amount = float(data.get("amount"))
    except (TypeError, ValueError):
        return jsonify({"error": "A numeric amount is required"}), 400

    payload, status = _bid_core(auction, auction_id, captain_id, amount)
    if status == 200:
        notify_outbid_async(auction, captain_id, amount)
    return jsonify(payload), status


def _drop_core(auction, auction_id, captain_id, auto=False):
    """Shared by the captain's own drop endpoint and admin's proxy-drop
    endpoint below -- see _bid_core's docstring for why this is factored out."""
    if not auction.get("current_player_id"):
        return {"error": "No player is currently up for bidding"}, 400

    player_id = auction["current_player_id"]
    player = _player_doc(auction_id, player_id)
    other_captain = auction["captain_b_id"] if captain_id == auction["captain_a_id"] else auction["captain_a_id"]

    # Scope "has the other captain already passed" and "who holds the active
    # bid" to actions taken SINCE this exact release. Without this, a player
    # who's the only one left in their category -- so gets released again
    # after an earlier no-bid pass -- carries the other captain's stale drop
    # record forward from that earlier round, letting a single fresh drop
    # from just one captain wrongly resolve "both passed" even though the
    # other captain never acted this time. Auctions already in flight when
    # this shipped won't have current_player_released_at set yet for their
    # current release; falling back to no scoping for just that one release
    # keeps the old behavior for it instead of erroring, and self-heals from
    # the very next release() call onward.
    released_at = auction.get("current_player_released_at")
    this_round = {"created_at": {"$gte": released_at}} if released_at else {}

    last_bid = mongo.db.auction_bids.find_one(
        {"auction_id": auction_id, "player_id": player_id, "action": "bid", **this_round},
        sort=[("created_at", -1)],
    )
    if last_bid and last_bid["captain_id"] == captain_id:
        return {"error": "That captain has the highest bid — they can't drop out now"}, 400

    drop_doc = {
        "auction_id": auction_id, "player_id": player_id, "captain_id": captain_id,
        "action": "drop", "amount": None, "created_at": utcnow(),
    }
    if auto:
        drop_doc["auto"] = True  # the bid countdown ran out on this captain
    mongo.db.auction_bids.insert_one(drop_doc)

    if last_bid and last_bid["captain_id"] == other_captain:
        # The other captain is the sole remaining bidder with an active bid — awarded immediately.
        mongo.db.auction_players.update_one(
            {"_id": ObjectId(player_id)},
            {"$set": {"status": "sold", "sold_to": other_captain,
                      "sold_price": last_bid["amount"], "assigned_via": "bid", "sold_at": utcnow()}},
        )
        # Leftover award FIRST, while current_player_id still points at the
        # player just sold: that keeps every other worker's auto-release
        # parked until the rest of the category has been handed over. Clearing
        # it first left a gap in which a poll could put up a player who was
        # about to be given away (see _clear_stale_current_player).
        _check_leftover_award(auction, player["category"])
        mongo.db.auctions.update_one(
            {"_id": auction["_id"], "current_player_id": player_id},
            {"$set": {"current_player_id": None}},
        )
        _record_event(auction_id, "sold", player_id, other_captain, last_bid["amount"])
        result = {"message": "Sold", "sold_to": other_captain, "sold_price": last_bid["amount"]}
        _maybe_auto_release_next(auction_id)
        return result, 200

    already_dropped = mongo.db.auction_bids.find_one({
        "auction_id": auction_id, "player_id": player_id, "captain_id": other_captain, "action": "drop", **this_round,
    })
    if not last_bid and already_dropped:
        # Both captains passed at the base price with no bids at all — stays
        # "available", but deprioritized: _next_release_candidate holds these
        # back until every other player in the category has already gone.
        mongo.db.auction_players.update_one({"_id": ObjectId(player_id)}, {"$set": {"deprioritized": True}})
        mongo.db.auctions.update_one({"_id": auction["_id"]}, {"$set": {"current_player_id": None}})
        _record_event(auction_id, "unsold", player_id)
        result = {"message": "Both captains passed — this player becomes the last option in their category"}
        _maybe_auto_release_next(auction_id)
        return result, 200

    return {"message": "Dropped"}, 200


@auction_bp.route("/auction/<auction_id>/drop", methods=["POST"])
@captain_required
@limiter.limit("60 per minute")
def drop_player(auction_id):
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    if auction["status"] != "active":
        return jsonify({"error": "Auction is not active"}), 400

    user = get_current_user()
    captain_id = str(user["_id"])
    if captain_id not in (auction["captain_a_id"], auction["captain_b_id"]):
        return jsonify({"error": "Only the two assigned captains can act in this auction"}), 403

    sold_player_id = auction.get("current_player_id")
    payload, status = _drop_core(auction, auction_id, captain_id)
    if status == 200 and payload.get("sold_to"):
        log_action(user["_id"], "sold", "auction_player", sold_player_id,
                   new_value={"sold_to": payload["sold_to"], "sold_price": payload["sold_price"]})
        _notify_player_sold(auction, sold_player_id, payload["sold_to"], payload["sold_price"])
    return jsonify(payload), status


# ── Admin proxy actions ──────────────────────────────────────────────────────
# For captains who aren't comfortable operating the bidding UI themselves --
# same real-world situation as two captains negotiating out loud (or over
# WhatsApp) while admin runs the actual auction. Admin picks which of the two
# captains an action is for and submits it here; _bid_core/_drop_core enforce
# the exact same rules a captain's own click would. Every action also drops a
# note in the shared chat so both captains see it confirmed in the same place
# they're watching, without admin having to type it out separately.

def _log_proxy_note(auction_id, admin_user, note):
    mongo.db.auction_chat.insert_one({
        "auction_id": auction_id,
        "sender_id": str(admin_user["_id"]),
        "sender_name": admin_user.get("name", "Admin"),
        "sender_role": "admin",
        "message": note,
        "created_at": utcnow(),
    })


def _notify_player_sold(auction, player_id, sold_to_captain_id, sold_price):
    """Best-effort — a lookup/notify failure here must never fail the bid/drop
    request that already committed the sale in Mongo."""
    try:
        player = _player_doc(str(auction["_id"]), player_id)
        player_user = mongo.db.users.find_one({"_id": ObjectId(player["user_id"])}) if player else None
        team_user = mongo.db.users.find_one({"_id": ObjectId(sold_to_captain_id)})
        captain_ids = [ObjectId(auction["captain_a_id"]), ObjectId(auction["captain_b_id"])]
        notify_event("player_sold", captain_ids, {
            "player_name": player_user["name"] if player_user else None,
            "team_name": team_user["name"] if team_user else None,
            "price": sold_price,
        })
    except Exception:
        logger.exception("_notify_player_sold: failed for player_id=%s", player_id)


def _require_auction_captain(auction, data):
    captain_id = data.get("captain_id")
    if captain_id not in (auction["captain_a_id"], auction["captain_b_id"]):
        return None, (jsonify({"error": "captain_id must be one of this auction's two assigned captains"}), 400)
    return captain_id, None


@auction_bp.route("/admin/auction/<auction_id>/proxy-bid", methods=["POST"])
@auction_admin_required
@limiter.limit("60 per minute")
def admin_proxy_bid(auction_id):
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    if auction["status"] != "active":
        return jsonify({"error": "Auction is not active"}), 400

    data = request.get_json(silent=True) or {}
    captain_id, err = _require_auction_captain(auction, data)
    if err:
        return err

    try:
        amount = float(data.get("amount"))
    except (TypeError, ValueError):
        return jsonify({"error": "A numeric amount is required"}), 400

    player = _player_doc(auction_id, auction.get("current_player_id")) if auction.get("current_player_id") else None
    payload, status = _bid_core(auction, auction_id, captain_id, amount)
    if status == 200:
        admin = get_current_user()
        captain_name = mongo.db.users.find_one({"_id": ObjectId(captain_id)}, {"name": 1}).get("name", "Captain")
        player_name = mongo.db.users.find_one({"_id": ObjectId(player["user_id"])}, {"name": 1}).get("name", "?") if player else "?"
        _log_proxy_note(auction_id, admin, f"📝 Recorded: {captain_name} bids {amount} on {player_name}")
    return jsonify(payload), status


@auction_bp.route("/admin/auction/<auction_id>/proxy-drop", methods=["POST"])
@auction_admin_required
@limiter.limit("60 per minute")
def admin_proxy_drop(auction_id):
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    if auction["status"] != "active":
        return jsonify({"error": "Auction is not active"}), 400

    data = request.get_json(silent=True) or {}
    captain_id, err = _require_auction_captain(auction, data)
    if err:
        return err

    player = _player_doc(auction_id, auction.get("current_player_id")) if auction.get("current_player_id") else None
    player_name = mongo.db.users.find_one({"_id": ObjectId(player["user_id"])}, {"name": 1}).get("name", "?") if player else "?"
    sold_player_id = auction.get("current_player_id")
    payload, status = _drop_core(auction, auction_id, captain_id)
    if status == 200:
        admin = get_current_user()
        captain_name = mongo.db.users.find_one({"_id": ObjectId(captain_id)}, {"name": 1}).get("name", "Captain")
        _log_proxy_note(auction_id, admin, f"📝 Recorded: {captain_name} drops on {player_name} — {payload['message']}")
        if payload.get("sold_to"):
            log_action(admin["_id"], "sold", "auction_player", sold_player_id,
                       new_value={"sold_to": payload["sold_to"], "sold_price": payload["sold_price"]})
            _notify_player_sold(auction, sold_player_id, payload["sold_to"], payload["sold_price"])
    return jsonify(payload), status


@auction_bp.route("/auction/<auction_id>/chat", methods=["POST"])
@captain_required
# Same ballpark as the bid endpoint's limit -- a captain typing several quick
# messages in a row during live bidding shouldn't hit this, it's only a
# backstop against a scripted flood.
@limiter.limit("30 per minute")
def send_chat_message(auction_id):
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404

    user = get_current_user()
    uid = str(user["_id"])
    # Identical access rule to get_auction below -- whoever can already see
    # this auction's live state can also post in its chat, nothing wider.
    is_participant = uid in (auction["captain_a_id"], auction["captain_b_id"])
    if not is_participant and not can_run_auctions(user):
        return jsonify({"error": "Access denied"}), 403

    data = request.get_json(silent=True) or {}
    text = (data.get("message") or "").strip()
    if not text:
        return jsonify({"error": "Message can't be empty"}), 400
    if len(text) > 500:
        return jsonify({"error": "Message is too long (max 500 characters)"}), 400

    mongo.db.auction_chat.insert_one({
        "auction_id": auction_id,
        "sender_id": uid,
        "sender_name": user.get("name", "?"),
        # Whichever of the two assigned captains sent it reads as "captain" --
        # anyone else who cleared the access check above is necessarily an
        # admin, shown as "admin" regardless of their own role field, so a
        # dual-role (is_admin) account watching without being one of the two
        # assigned captains here still labels correctly.
        "sender_role": "captain" if is_participant else "admin",
        "message": text,
        "created_at": utcnow(),
    })
    return jsonify({"message": "Sent"}), 201


@auction_bp.route("/auction/<auction_id>/free-pick", methods=["POST"])
@captain_required
@limiter.limit("20 per minute")
def free_pick(auction_id):
    """
    Once the OTHER captain's purse is fully drained (0 points — they
    literally cannot bid the 8.5 floor anymore, in any category), the solvent
    captain can claim any remaining unsold player, in any category, for free
    — without needing admin to release it first or going through a bid/drop
    cycle against an opponent who can no longer contest anything. Still capped
    by the solvent captain's own per-category quota (see the check below), so
    this can never let them exceed their own fair share — whatever's left
    over after that goes to the drained captain via _check_leftover_award,
    same as it would after any other quota-filling pick.
    """
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    if auction["status"] != "active":
        return jsonify({"error": "Auction is not active"}), 400

    user = get_current_user()
    captain_id = str(user["_id"])
    if captain_id not in (auction["captain_a_id"], auction["captain_b_id"]):
        return jsonify({"error": "Only the two assigned captains can act in this auction"}), 403

    other_captain = auction["captain_b_id"] if captain_id == auction["captain_a_id"] else auction["captain_a_id"]
    if _captain_points_remaining(auction, other_captain) > 0:
        return jsonify({"error": "Free pick is only available once the other captain's points are fully drained"}), 400

    data = request.get_json(silent=True) or {}
    player_id = data.get("player_id")
    player = _player_doc(auction_id, player_id) if player_id else None
    if not player or player["status"] != "available":
        return jsonify({"error": "Player not available"}), 400

    # Same quota cap normal bidding enforces — without this, the solvent
    # captain could free-pick every remaining player in a category once the
    # opponent is drained, taking far more than their fair half instead of
    # just what's left within their own quota.
    quota = _group_quota(auction, player["category"])
    count, _ = _captain_counts(auction, captain_id, player["category"])
    if count >= quota:
        return jsonify({"error": "You've already filled your quota for this category"}), 400

    mongo.db.auction_players.update_one(
        {"_id": player["_id"]},
        {"$set": {"status": "free_assigned", "sold_to": captain_id, "sold_price": 0,
                  "assigned_via": "free_pick", "sold_at": utcnow()}},
    )
    mongo.db.auction_bids.insert_one({
        "auction_id": auction_id, "player_id": str(player["_id"]), "captain_id": captain_id,
        "action": "free_pick", "amount": 0, "created_at": utcnow(),
    })
    if auction.get("current_player_id") == str(player["_id"]):
        mongo.db.auctions.update_one({"_id": auction["_id"]}, {"$set": {"current_player_id": None}})

    # A free-pick counts toward quota same as a bid win — if it just pushed the
    # picking captain to their group quota, the rest of that group should
    # transfer to the other captain immediately too, not sit unresolved.
    auction = _auction_or_404(auction_id)
    _check_leftover_award(auction, player["category"])
    _record_event(auction_id, "free", str(player["_id"]), captain_id, 0)
    _maybe_auto_release_next(auction_id)

    return jsonify({"message": "Player picked for free"})


# ── Live-auction experience: countdown, sold moments, presence, reactions ────
# Everything below feeds the "real auction" screens (captain page, big-screen
# TV view, spectators). None of it changes who can buy whom -- apart from the
# bid countdown, which is an admin setting (0 = off).

ACTIVE_ACTIONS = ("bid", "drop", "void")
PRESENCE_WINDOW_SECONDS = 25
REACTION_WINDOW_SECONDS = 15
REACTION_EMOJIS = ("👏", "🔥", "😮", "😂", "🏏", "💰")
_presence_written = {}  # (auction_id, user_id) -> last write, per process


def _record_event(auction_id, kind, player_id, to_captain=None, price=None):
    """The latest sold / unsold / free moment, kept on the auction so every
    screen can play the same SOLD animation exactly once (by event id)."""
    mongo.db.auctions.update_one(
        {"_id": ObjectId(auction_id)},
        {"$set": {"last_event": {
            "id": str(ObjectId()), "kind": kind, "player_id": player_id,
            "to": to_captain, "price": price, "at": utcnow(),
        }}},
    )


def _last_event_view(auction, users_map, reveal_prices):
    event = auction.get("last_event")
    if not event:
        return None
    player = mongo.db.auction_players.find_one({"_id": ObjectId(event["player_id"])}) if event.get("player_id") else None
    user = users_map.get(player["user_id"]) if player else None
    if player and not user:
        user = mongo.db.users.find_one({"_id": ObjectId(player["user_id"])}) or {}
    to = users_map.get(event.get("to")) or {}
    return {
        "id": event["id"], "kind": event["kind"],
        "player_name": (user or {}).get("name", "?"),
        "category": player["category"] if player else None,
        "to_name": to.get("name"), "to_team": to.get("team_name") or None,
        "to_captain_id": event.get("to"),
        "price": event.get("price") if reveal_prices else None,
        "at_iso": to_iso_utc(event.get("at")),
    }


def _countdown_state(auction):
    """What the clock on the current player is counting down to, or None.
    kind = "idle" (nobody has acted: passed when it ends), "bid" (someone
    leads: SOLD to them when it ends) or "pass" (one captain passed: unsold
    when it ends). `silent` is the captain who must answer before the end."""
    if auction.get("status") != "active" or auction.get("is_paused"):
        return None
    player_id = auction.get("current_player_id")
    released_at = auction.get("current_player_released_at")
    if not player_id or not released_at:
        return None
    auction_id = str(auction["_id"])
    this_round = {"auction_id": auction_id, "player_id": player_id, "created_at": {"$gte": released_at}}
    last_action = mongo.db.auction_bids.find_one(
        {**this_round, "action": {"$in": list(ACTIVE_ACTIONS)}}, sort=[("created_at", -1)],
    )
    if not last_action:
        timeout = auction.get("release_timeout_seconds") or PLAYER_RELEASE_TIMEOUT_SECONDS
        return {"kind": "idle", "since": released_at, "seconds": timeout, "silent": None, "action_id": None}
    seconds = auction.get("bid_countdown_seconds") or 0
    if not seconds:
        return None
    last_bid = mongo.db.auction_bids.find_one({**this_round, "action": "bid"}, sort=[("created_at", -1)])
    a, b = auction["captain_a_id"], auction["captain_b_id"]
    if last_bid:
        kind, silent = "bid", (b if last_bid["captain_id"] == a else a)
    else:
        dropped = mongo.db.auction_bids.find_one({**this_round, "action": "drop"}, sort=[("created_at", -1)])
        if not dropped:
            return None  # only a cancelled bid so far -- nothing to resolve yet
        kind, silent = "pass", (b if dropped["captain_id"] == a else a)
    return {"kind": kind, "since": last_action["created_at"], "seconds": seconds,
            "silent": silent, "action_id": str(last_action["_id"])}


def _countdown_for(auction):
    state = _countdown_state(auction)
    if not state:
        return None
    return {
        "kind": state["kind"], "seconds": state["seconds"],
        "ends_at_iso": to_iso_utc(state["since"] + timedelta(seconds=state["seconds"])),
        "waiting_on": state["silent"],
    }


def _maybe_countdown_resolve(auction):
    """Going once, going twice… When the bid countdown runs out, the captain
    who didn't answer counts as passed: a standing bid is SOLD to its leader;
    a lone pass becomes "both passed" (unsold, back of the category). Exactly
    the same path as that captain pressing Pass, so every rule still applies.
    Claimed with a compare-and-swap on the triggering action, so two workers
    (or a last-second real click) can never resolve the same moment twice."""
    state = _countdown_state(auction)
    if not state or state["kind"] == "idle" or not state["silent"]:
        return
    if utcnow() - state["since"] < timedelta(seconds=state["seconds"]):
        return
    claimed = mongo.db.auctions.update_one(
        {"_id": auction["_id"], "current_player_id": auction["current_player_id"],
         "current_player_released_at": auction["current_player_released_at"],
         "countdown_claimed": {"$ne": state["action_id"]}},
        {"$set": {"countdown_claimed": state["action_id"]}},
    )
    if claimed.modified_count == 0:
        return
    auction_id = str(auction["_id"])
    player_id = auction["current_player_id"]
    payload, status = _drop_core(_auction_or_404(auction_id), auction_id, state["silent"], auto=True)
    if status == 200 and payload.get("sold_to"):
        _notify_player_sold(auction, player_id, payload["sold_to"], payload["sold_price"])


def touch_presence(auction, user_id):
    key = (str(auction["_id"]), user_id)
    now = utcnow()
    last = _presence_written.get(key)
    if last and (now - last).total_seconds() < 8:
        return
    _presence_written[key] = now
    mongo.db.auction_presence.update_one(
        {"auction_id": key[0], "user_id": user_id}, {"$set": {"seen_at": now}}, upsert=True,
    )


def _presence_for(auction):
    since = utcnow() - timedelta(seconds=PRESENCE_WINDOW_SECONDS)
    online = {d["user_id"] for d in mongo.db.auction_presence.find(
        {"auction_id": str(auction["_id"]), "seen_at": {"$gte": since}}, {"user_id": 1})}
    return {
        "captain_a_online": auction["captain_a_id"] in online,
        "captain_b_online": auction["captain_b_id"] in online,
        "watching": len(online),
    }


def _captain_online(auction_id, user_id):
    since = utcnow() - timedelta(seconds=PRESENCE_WINDOW_SECONDS)
    return mongo.db.auction_presence.find_one(
        {"auction_id": auction_id, "user_id": user_id, "seen_at": {"$gte": since}}) is not None


def _recent_reactions(auction_id):
    since = utcnow() - timedelta(seconds=REACTION_WINDOW_SECONDS)
    docs = mongo.db.auction_reactions.find(
        {"auction_id": auction_id, "created_at": {"$gte": since}}).sort("created_at", -1).limit(30)
    return [{"id": str(d["_id"]), "emoji": d["emoji"], "name": d.get("name", "")} for d in docs][::-1]


def _auction_summary(auction, players, users_map):
    """Post-auction highlights -- counts and names only, never prices (those
    stay confidential once an auction is completed)."""
    auction_id = str(auction["_id"])
    bids = list(mongo.db.auction_bids.find({"auction_id": auction_id, "action": "bid"}, {"player_id": 1}))
    per_player = {}
    for b in bids:
        per_player[b["player_id"]] = per_player.get(b["player_id"], 0) + 1
    by_id = {str(p["_id"]): p for p in players}
    name_of = lambda pid: users_map.get(by_id.get(pid, {}).get("user_id"), {}).get("name", "?")
    # A "most wanted" player needs an actual contest (2+ bids).
    contested = sorted(((pid, n) for pid, n in per_player.items() if n >= 2), key=lambda kv: -kv[1])[:3]
    sold_times = [p["sold_at"] for p in players if p.get("sold_at")]
    started = auction.get("started_at")
    minutes = None
    if started and sold_times:
        minutes = max(1, round((max(sold_times) - started).total_seconds() / 60))
    unsold_rounds = mongo.db.auction_bids.count_documents({"auction_id": auction_id, "action": "timeout_drop"}) + \
        sum(1 for p in players if p.get("deprioritized"))
    first_pick = {}
    for cid in (auction["captain_a_id"], auction["captain_b_id"]):
        mine = sorted((p for p in players if p.get("sold_to") == cid and p.get("assigned_via") == "bid"),
                      key=lambda p: p.get("sold_at") or datetime.min)
        first_pick[cid] = users_map.get(mine[0]["user_id"], {}).get("name") if mine else None
    return {
        "total_bids": len(bids),
        "bidding_wars": sum(1 for n in per_player.values() if n >= 2),
        "players_bid_on": len(per_player),
        "players_free": sum(1 for p in players if p.get("assigned_via") in ("leftover_free", "free_pick")),
        "most_contested": [{"name": name_of(pid), "bids": n} for pid, n in contested],
        "minutes": minutes,
        "unsold_rounds": unsold_rounds,
        "first_pick_a": first_pick[auction["captain_a_id"]],
        "first_pick_b": first_pick[auction["captain_b_id"]],
    }


def spectator_view(payload):
    """What a member who isn't one of the two captains (or staff) sees: the
    whole live show -- player, who leads, the clock, SOLD moments, rosters --
    but no points, prices or bid amounts, and not the captains' chat."""
    import copy
    out = copy.deepcopy(payload)
    for key in ("captain_a", "captain_b"):
        c = out.get(key)
        if c:
            c["points_remaining"] = None
            c["is_drained"] = None
            for r in c.get("roster", []):
                r["price"] = None
                r["assigned_via"] = None
    cp = out.get("current_player")
    if cp:
        cp["current_high_bid"] = None
    for b in out.get("bid_feed", []):
        b["amount"] = None
    if out.get("last_event"):
        out["last_event"]["price"] = None
    out["chat_feed"] = []
    out["spectator"] = True
    return out


def notify_outbid_async(auction, bidder_id, amount):
    """Push "you've been outbid" to the other captain -- only when their
    auction screen isn't open (no live presence), so nobody watching the
    screen gets a notification for every raise. Sent off the request thread:
    web push calls are slow and must never delay the bid itself."""
    from flask import current_app
    import threading
    other = auction["captain_b_id"] if bidder_id == auction["captain_a_id"] else auction["captain_a_id"]
    auction_id = str(auction["_id"])
    if _captain_online(auction_id, other):
        return
    app = current_app._get_current_object()
    bidder = mongo.db.users.find_one({"_id": ObjectId(bidder_id)}, {"name": 1}) or {}

    def send():
        with app.app_context():
            try:
                from ..services.push import send_push_to_user_ids
                send_push_to_user_ids([ObjectId(other)], {
                    "title": "You've been outbid",
                    "body": f"{bidder.get('name', 'The other captain')} bid {amount} — your move.",
                    "url": f"/auction/{auction_id}", "tag": f"auction-{auction_id}",
                })
            except Exception:
                logger.exception("outbid push failed")
    threading.Thread(target=send, daemon=True).start()


@auction_bp.route("/auction/live", methods=["GET"])
@jwt_required()
def list_live_auctions():
    """Live (pending or active) auctions this person may open: every one for
    an auction admin, otherwise only one they are a captain in."""
    user = get_current_user()
    if not user:
        return jsonify({"error": "Access denied"}), 403
    query = {"status": {"$in": ["pending", "active"]}}
    if not can_run_auctions(user):
        uid = str(user["_id"])
        query["$or"] = [{"captain_a_id": uid}, {"captain_b_id": uid}]
    out = []
    for a in mongo.db.auctions.find(query).sort("created_at", -1).limit(10):
        names = {str(u["_id"]): u.get("name", "?") for u in mongo.db.users.find(
            {"_id": {"$in": [ObjectId(a["captain_a_id"]), ObjectId(a["captain_b_id"])]}}, {"name": 1})}
        out.append({
            "id": str(a["_id"]), "status": a["status"], "is_test": a.get("is_test", False),
            "match_label": _auction_match_label(a),
            "captain_a": names.get(a["captain_a_id"], "?"), "captain_b": names.get(a["captain_b_id"], "?"),
        })
    return jsonify({"auctions": out})


@auction_bp.route("/auction/<auction_id>/react", methods=["POST"])
@jwt_required()
@limiter.limit("30 per minute")
def react(auction_id):
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    if auction["status"] not in ("pending", "active"):
        return jsonify({"error": "Reactions are only for a live auction"}), 400
    refused = _refuse_viewer(auction, get_current_user() or {"_id": None})
    if refused:
        return refused
    emoji = (request.get_json(silent=True) or {}).get("emoji")
    if emoji not in REACTION_EMOJIS:
        return jsonify({"error": "Unknown reaction"}), 400
    user = get_current_user()
    if not user:
        return jsonify({"error": "Access denied"}), 403
    mongo.db.auction_reactions.insert_one({
        "auction_id": auction_id, "emoji": emoji, "user_id": str(user["_id"]),
        "name": user.get("name", ""), "created_at": utcnow(),
    })
    return jsonify({"message": "ok"}), 201


@auction_bp.route("/admin/auction/<auction_id>/void-last-bid", methods=["POST"])
@auction_admin_required
def void_last_bid(auction_id):
    """Takes back the latest bid on the player up now -- for a fat-finger or
    misheard bid. The previous bid (or the base price) becomes the top bid
    again, the clock restarts, and both captains see a note in the chat."""
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    if auction["status"] != "active" or not auction.get("current_player_id"):
        return jsonify({"error": "No player is up for bidding"}), 400
    player_id = auction["current_player_id"]
    released_at = auction.get("current_player_released_at")
    query = {"auction_id": auction_id, "player_id": player_id, "action": "bid"}
    if released_at:
        query["created_at"] = {"$gte": released_at}
    last_bid = mongo.db.auction_bids.find_one(query, sort=[("created_at", -1)])
    if not last_bid:
        return jsonify({"error": "There's no bid on this player to cancel"}), 400
    admin = get_current_user()
    result = mongo.db.auction_bids.update_one(
        {"_id": last_bid["_id"], "action": "bid"},
        {"$set": {"action": "voided_bid", "voided_by": str(admin["_id"]), "voided_at": utcnow()}},
    )
    if result.modified_count == 0:
        return jsonify({"error": "That bid was already cancelled"}), 409
    mongo.db.auction_bids.insert_one({
        "auction_id": auction_id, "player_id": player_id, "captain_id": last_bid["captain_id"],
        "action": "void", "amount": last_bid["amount"], "created_at": utcnow(),
    })
    bidder = mongo.db.users.find_one({"_id": ObjectId(last_bid["captain_id"])}, {"name": 1}) or {}
    player = _player_doc(auction_id, player_id)
    pname = (mongo.db.users.find_one({"_id": ObjectId(player["user_id"])}, {"name": 1}) or {}).get("name", "?") if player else "?"
    _log_proxy_note(auction_id, admin, f"Admin cancelled {bidder.get('name', '?')}'s bid of {last_bid['amount']} on {pname}.")
    log_action(admin["_id"], "void_bid", "auction_bid", str(last_bid["_id"]),
               old_value={"amount": last_bid["amount"], "captain_id": last_bid["captain_id"]})
    return jsonify({"message": f"Cancelled {bidder.get('name', '?')}'s bid of {last_bid['amount']}"})


# ── Live stream (Server-Sent Events) ─────────────────────────────────────────

STREAM_SECONDS = 300      # client reconnects after this; keeps threads from piling up
HEARTBEAT_SECONDS = 10


def live_fingerprint(auction):
    """Cheap "did anything visible change?" check for the live watcher."""
    aid = str(auction["_id"])
    since = utcnow() - timedelta(seconds=PRESENCE_WINDOW_SECONDS)
    online = sorted(d["user_id"] for d in mongo.db.auction_presence.find(
        {"auction_id": aid, "seen_at": {"$gte": since}}, {"user_id": 1}))
    return (
        auction.get("status"), auction.get("current_player_id"), auction.get("current_player_released_at"),
        auction.get("is_paused"), auction.get("auto_release_category"),
        bool(auction.get("captain_a_joined_at")), bool(auction.get("captain_b_joined_at")),
        (auction.get("last_event") or {}).get("id"),
        mongo.db.auction_bids.count_documents({"auction_id": aid}),
        mongo.db.auction_chat.count_documents({"auction_id": aid}),
        mongo.db.auction_reactions.count_documents({"auction_id": aid}),
        tuple(online),
    )


@auction_bp.after_request
def _poke_live_watchers(response):
    """Any successful change to an auction wakes this process's live watcher
    so open screens update straight away instead of on the next check."""
    if request.method == "POST" and response.status_code < 400:
        auction_id = (request.view_args or {}).get("auction_id")
        if auction_id:
            from ..services import auction_live
            auction_live.poke(auction_id)
    return response


@auction_bp.route("/auction/<auction_id>/stream", methods=["GET"])
@jwt_required()
def stream_auction(auction_id):
    from ..services import auction_live
    auction = _auction_or_404(auction_id)
    if not auction:
        return jsonify({"error": "Auction not found"}), 404
    user = get_current_user()
    if not user:
        return jsonify({"error": "Access denied"}), 403
    audience = audience_for(auction, user)
    if audience is None:
        return jsonify({"error": "Only the two captains and the auction admins can see a live auction"}), 403
    mark_viewer(auction, user)
    try:
        watcher = auction_live.subscribe(current_app._get_current_object(), auction_id)
    except auction_live.StreamsFull:
        return jsonify({"error": "Live updates are busy — falling back to refresh"}), 503
    viewer = {"_id": auction["_id"]}
    uid = str(user["_id"])
    dumps = current_app.json.dumps

    def events():
        try:
            yield "retry: 3000\n\n"
            seen, started, last_beat = -1, time.monotonic(), time.monotonic()
            while time.monotonic() - started < STREAM_SECONDS:
                payload, seen, gone = watcher.wait(seen, audience, timeout=2)
                if gone:
                    yield "event: gone\ndata: {}\n\n"
                    return
                if payload is not None:
                    # The payload is built once and shared; stamp the time it
                    # is SENT, or a late joiner's clock correction (countdown,
                    # SOLD freshness) is off by however old the payload is.
                    yield f"event: auction\ndata: {dumps({**payload, 'server_now_iso': to_iso_utc(utcnow())})}\n\n"
                if time.monotonic() - last_beat >= HEARTBEAT_SECONDS:
                    last_beat = time.monotonic()
                    touch_presence(viewer, uid)
                    yield ": ping\n\n"
        finally:
            auction_live.unsubscribe(watcher)

    response = Response(stream_with_context(events()), mimetype="text/event-stream")
    response.headers["Cache-Control"] = "no-cache, no-transform"
    response.headers["X-Accel-Buffering"] = "no"  # nginx: pass each event straight through
    return response
