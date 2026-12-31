from flask import Blueprint, request, jsonify, make_response, send_file
import io
from flask_jwt_extended import jwt_required, get_jwt_identity
from bson import ObjectId
from pymongo import UpdateOne
from pymongo.errors import DuplicateKeyError
from werkzeug.security import generate_password_hash
from datetime import datetime
import pytz

from .. import mongo
from ..utils.auth import admin_required, admin_only_required, can_run_auctions, get_current_user
from ..utils.time_utils import (
    is_voting_window_open, format_ist, now_ist, IST, suggested_window_for_slot,
    effective_match_date_str, get_match_weekend_dates, match_datetime_for_slot, to_iso_utc,
    utc_to_ist, utcnow,
)
from ..utils.export import build_csv_report
from ..services.weather import get_forecast_for_slot
from ..services.next_match import next_match_context, next_match_label
from ..utils.passwords import validate_password, generate_temp_password
from ..utils.audit import log_action
from ..services.players import create_player, free_player_code, new_password

admin_bp = Blueprint("admin", __name__)


def _user_to_dict(u, next_match_available=False):
    # Every captain is also a player — they should be able to cast their own
    # vote even on a weekend their team has no match scheduled — so this isn't
    # a one-off flag, it's implied by the role.
    is_player = True if u["role"] == "captain" else u.get("is_player", False)
    return {
        "id": str(u["_id"]),
        "name": u["name"],
        "team_code": u["team_code"],
        "team_name": u.get("team_name", ""),
        "role": u["role"],
        "is_active": u.get("is_active", True),
        "is_player": is_player,
        "is_admin": u.get("is_admin", False),
        "matches_scheduled": u.get("matches_scheduled", 0),
        "matches_played": u.get("matches_played", 0),
        "tournament_status": u.get("tournament_status", "not_played"),
        "auction_category": u.get("auction_category"),
        "attendance_count": u.get("attendance_count", 0),
        "knockout_eligible": u.get("knockout_eligible", False),
        "batting_average": u.get("batting_average"),
        "strike_rate": u.get("strike_rate"),
        "bowling_average": u.get("bowling_average"),
        "economy": u.get("economy"),
        "matches_present": u.get("matches_present"),
        "total_matches": u.get("total_matches"),
        "attendance_percentage": u.get("attendance_percentage"),
        "must_change_password": u.get("must_change_password", False),
        "device_locked": bool(u.get("device_id")),
        "created_at": format_ist(u.get("created_at")),
        # Scoped to the next chronological match only (see
        # services/next_match.py) — deliberately binary: "maybe", not-yet-voted, and "no voting
        # window open yet" all read as False here, same as an explicit
        # not_available vote. Only list_players() passes a real computed
        # value; every other caller gets the harmless default since none of
        # them render this field.
        "next_match_available": next_match_available,
    }


AUCTION_CATEGORIES = {"extra_power_allrounder", "extra_power_batsman", "power", "power_batsman", "classic"}

# Normally captain/player role IS the voter roster. A handful of accounts
# (role=="admin") are also flagged is_player=True so the same admin login can
# vote too, without becoming a captain or player account — this OR-arm is what
# lets those accounts show up everywhere a voter roster is built (dashboard,
# summary, exports, auction pool).
VOTER_FILTER = {"$or": [{"role": {"$in": ["captain", "player"]}}, {"is_player": True}]}

# Narrower than VOTER_FILTER — used only by the player-management mutation
# routes below, so they additionally match admin+is_player accounts without
# also picking up captains who happen to have is_player=True (those already
# have their own update_captain/remove_captain routes; letting update_player
# match them too would just create two overlapping edit paths for the same row).
ADMIN_VOTER_FILTER = {"role": "admin", "is_player": True}


def _refuse_if_admin_account(target):
    """Only a full admin may change another admin's login, role or access —
    otherwise an organizer could set an admin's password and sign in as them."""
    me = get_current_user()
    i_am_full = bool(me) and (me.get("role") == "admin" or me.get("is_admin") is True)
    if target and not i_am_full and (target.get("role") == "admin" or target.get("is_admin") is True):
        return jsonify({"error": "Only a full admin can change an admin's account"}), 403
    return None


def _reset_password(user_id, role):
    """Shared by the captain/player reset-password routes below. Generates a
    fresh temp password (never needs the old one), forces a change on next
    login, revokes any session already in that account's hands (same
    token_version mechanism as self-service change-password), and logs who
    did it to whom — the accountability trail requirement #3.4 asked for."""
    acting_admin = get_current_user()
    target = mongo.db.users.find_one({"_id": ObjectId(user_id), "role": role})
    if not target:
        return jsonify({"error": f"{role.title()} not found"}), 404
    refused = _refuse_if_admin_account(target)
    if refused:
        return refused

    temp_password = generate_temp_password()
    mongo.db.users.update_one(
        {"_id": target["_id"]},
        {"$set": {"password_hash": generate_password_hash(temp_password), "must_change_password": True},
         "$inc": {"token_version": 1}},
    )
    mongo.db.password_resets.insert_one({
        "admin_id": str(acting_admin["_id"]),
        "admin_name": acting_admin["name"],
        "target_user_id": str(target["_id"]),
        "target_user_name": target["name"],
        "target_role": role,
        "reset_at": utcnow(),
    })
    return jsonify({"message": "Password reset", "temp_password": temp_password, "password": temp_password,
                    "team_code": target.get("team_code"), "name": target.get("name")})


def _increment_attendance(user_id, role):
    """+1 attendance for one player/captain, independent of everyone else —
    each person's own matches_present and total_matches both advance by 1 on
    their own click, there's no shared "this match happened" event tying
    multiple people's numbers together. attendance_percentage is recomputed
    from the two right away so it's never stale relative to the counts it's
    derived from."""
    target = mongo.db.users.find_one({"_id": ObjectId(user_id), "role": role})
    if not target:
        return jsonify({"error": f"{role.title()} not found"}), 404

    matches_present = (target.get("matches_present") or 0) + 1
    total_matches = (target.get("total_matches") or 0) + 1
    attendance_percentage = round(matches_present / total_matches * 100, 2)

    mongo.db.users.update_one(
        {"_id": target["_id"]},
        {"$set": {
            "matches_present": matches_present,
            "total_matches": total_matches,
            "attendance_percentage": attendance_percentage,
        }},
    )
    return jsonify({
        "message": f"{target['name']}'s attendance updated",
        "matches_present": matches_present,
        "total_matches": total_matches,
        "attendance_percentage": attendance_percentage,
    })


def _parse_average(value):
    """None clears the stat (not yet recorded); anything else must be a
    non-negative number — a captain's release order shouldn't silently break
    on a bad value slipping through."""
    if value is None or value == "":
        return None
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        raise ValueError("must be a number")
    if parsed < 0:
        raise ValueError("must not be negative")
    return parsed


def _match_identity(slot):
    """Which match a slot is, in words: the two fixture teams (None for the
    fixed weekend / one-off slots, which have no teams) plus its real
    calendar date and display time. Shared by the Admin Dashboard's stat
    cards and vote matrix so both label a match identically."""
    return {
        "team_a_name": slot.get("team_a_name"),
        "team_b_name": slot.get("team_b_name"),
        "group": slot.get("group"),
        "match_time": slot.get("match_time", ""),
        "resolved_match_date": effective_match_date_str(slot),
    }


def _slot_to_dict(slot):
    return {
        "id": str(slot["_id"]),
        "slot_number": slot["slot_number"],
        "day": slot["day"],
        "time_of_day": slot["time_of_day"],
        "match_time": slot.get("match_time", ""),
        "match_date": slot.get("match_date"),
        "resolved_match_date": effective_match_date_str(slot),
        "date_override": slot.get("date_override"),
        "description": slot.get("description", ""),
        "is_adhoc": slot.get("is_adhoc", False),
        "team_a_id": slot.get("team_a_id"),
        "team_a_name": slot.get("team_a_name"),
        "team_b_id": slot.get("team_b_id"),
        "team_b_name": slot.get("team_b_name"),
        "group": slot.get("group"),
        "tournament_fixture_id": slot.get("tournament_fixture_id"),
    }


def _get_active_window(slot_id):
    return mongo.db.voting_windows.find_one({"slot_id": slot_id, "is_active": True})


def _window_info(window):
    if not window:
        return {"id": None, "is_open": False, "opens_at": None, "closes_at": None,
                "is_cancelled": False, "cancel_reason": None}
    return {
        "id": str(window["_id"]),
        "is_open": is_voting_window_open(window["opens_at"], window["closes_at"]),
        "opens_at": format_ist(window["opens_at"]),
        "closes_at": format_ist(window["closes_at"]),
        "is_cancelled": bool(window.get("is_cancelled")),
        "cancel_reason": window.get("cancel_reason"),
    }


# Window Dashboard status label -- deliberately not folded into _window_info()
# above, since that helper is also called by dashboard() on every 10s poll
# and doesn't need the extra auctions lookup this requires. Cancelled always
# wins even over a completed auction (an explicit admin cancellation is the
# more authoritative signal); "auction_completed" only applies once voting
# has actually closed, not while it's still open.
def _window_status(window, window_info, linked_auction):
    if window_info["is_cancelled"]:
        return "cancelled"
    if now_ist() < utc_to_ist(window["opens_at"]):
        return "scheduled"
    if window_info["is_open"]:
        return "open"
    if linked_auction and linked_auction.get("status") == "completed":
        return "auction_completed"
    return "closed"


# ── Dashboard ──────────────────────────────────────────────────────────────────

@admin_bp.route("/dashboard", methods=["GET"])
@admin_required
def dashboard():
    voters = list(mongo.db.users.find({"is_active": True, **VOTER_FILTER}).sort("name", 1))
    slots = list(mongo.db.match_slots.find({"is_active": {"$ne": False}}).sort("slot_number", 1))

    # Resolve every slot's own active window in ONE query instead of one
    # find_one per slot -- this endpoint is polled every 5-10s from two
    # different admin pages, so N per-slot round trips compounds fast with
    # both open during a live weekend. At most one active window per slot,
    # so the dict comprehension below is safe.
    slot_ids = [str(s["_id"]) for s in slots]
    slot_windows = {
        w["slot_id"]: w
        for w in mongo.db.voting_windows.find({"slot_id": {"$in": slot_ids}, "is_active": True})
    }

    # Same batching for the "does this window already have an auction"
    # lookup below -- was one find_one per slot-with-a-window, now one query
    # for all of them, keeping (for each window_id) only the most recently
    # created auction, matching the original per-slot sort=[("created_at",
    # -1)] behavior.
    window_ids = [str(w["_id"]) for w in slot_windows.values()]
    linked_auction_by_window = {}
    if window_ids:
        for a in mongo.db.auctions.find({"window_id": {"$in": window_ids}}).sort("created_at", -1):
            linked_auction_by_window.setdefault(a["window_id"], a)

    all_votes = list(mongo.db.votes.find({
        "$or": [
            {"slot_id": sid, "window_id": str(w["_id"])}
            for sid, w in slot_windows.items() if w
        ]
    })) if any(slot_windows.values()) else []
    vote_map = {(v["captain_id"], v["slot_id"]): v for v in all_votes}

    # Build voter × slot matrix
    matrix = []
    for voter in voters:
        cid = str(voter["_id"])
        row = {"captain": _user_to_dict(voter), "votes": []}
        for slot in slots:
            sid = str(slot["_id"])
            vote = vote_map.get((cid, sid))
            row["votes"].append({
                "slot_id": sid,
                "slot_label": f"Slot {slot['slot_number']}",
                "day": slot["day"],
                "time_of_day": slot["time_of_day"],
                **_match_identity(slot),
                "availability": vote["availability"] if vote else None,
                "voted_at": format_ist(vote["voted_at"]) if vote else None,
            })
        matrix.append(row)

    # Per-slot summary
    slot_summary = []
    open_count = 0
    for slot in slots:
        sid = str(slot["_id"])
        slot_votes = [v for v in all_votes if v["slot_id"] == sid]
        window_info = _window_info(slot_windows.get(sid))
        if window_info["is_open"]:
            open_count += 1
        if slot_windows.get(sid):
            linked_auction = linked_auction_by_window.get(str(slot_windows[sid]["_id"]))
            window_info["status"] = _window_status(slot_windows[sid], window_info, linked_auction)
        slot_summary.append({
            "slot_id": sid,
            "slot_number": slot["slot_number"],
            "day": slot["day"],
            "time_of_day": slot["time_of_day"],
            "match_date": slot.get("match_date"),
            **_match_identity(slot),
            "is_adhoc": slot.get("is_adhoc", False),
            "label": f"Slot {slot['slot_number']} — {slot['day']} {slot['time_of_day']}",
            "available": sum(1 for v in slot_votes if v["availability"] == "available"),
            "not_available": sum(1 for v in slot_votes if v["availability"] == "not_available"),
            "maybe": sum(1 for v in slot_votes if v["availability"] == "maybe"),
            "no_response": len(voters) - len(slot_votes),
            "window": window_info,
            "weather": get_forecast_for_slot(slot),
        })

    # Same "only what's still actionable" rule as the Window Dashboard
    # (VotingWindow.jsx) -- Cancelled, Closed, and Auction Completed matches
    # have nothing left to do, so the Admin Dashboard's per-slot stat cards
    # drop them. Scoped to just this "slots" list, not vote_matrix -- that's
    # still built from the full, unfiltered `slots` above and stays that way,
    # since VotingWindow.jsx and Auction.jsx both poll this same endpoint
    # purely for vote_matrix (their own slot lists come from GET
    # /admin/window instead) and would otherwise lose per-category confirmed
    # counts for a closed-but-unauctioned match right when Auction's
    # "Compare Available Slots" needs them most.
    ARCHIVED_STATUSES = {"cancelled", "closed", "auction_completed"}
    visible_slots = [s for s in slot_summary if s["window"].get("status") not in ARCHIVED_STATUSES]

    return jsonify({
        "open_count": open_count,
        "total_slots": len(slots),
        "captains_total": len(voters),
        "captains_voted": len({v["captain_id"] for v in all_votes}),
        "slots": visible_slots,
        "vote_matrix": matrix,
    })


# Split out from dashboard() above on purpose — that endpoint is polled every
# 10s from the Admin Dashboard page (see its frontend comment), so heavier
# trend/aggregate queries that only need to run once per page load belong in
# their own endpoint rather than adding weight to a hot polling loop.
@admin_bp.route("/dashboard/insights", methods=["GET"])
@admin_required
def dashboard_insights():
    # Attendance trend — one point per recorded league match, in the order
    # they happened (created_at, same ordering list_league_matches already uses).
    matches = list(mongo.db.league_matches.find({}).sort("created_at", 1))
    attendance_trend = [
        {
            "match_id": str(m["_id"]),
            "label": m.get("label") or m.get("match_date") or format_ist(m.get("created_at")),
            "attendee_count": len(m.get("attendee_ids", [])),
        }
        for m in matches
    ]

    # Auction spend per category — summed across every player any auction has
    # actually sold via bidding (status=="sold"; free/leftover assignments have
    # no real bid price and are excluded, same distinction the auction module
    # itself already draws via assigned_via). sold_price is a points-budget
    # value (POINTS_BUDGET=17, STARTING_PRICE=8.5 — see auction.py), NOT a
    # currency amount — this app has no rupee/currency concept anywhere in
    # the auction module. The frontend must label/format this as points.
    spend_by_category = {}
    for p in mongo.db.auction_players.find({"status": "sold"}, {"category": 1, "sold_price": 1}):
        cat = p.get("category", "unknown")
        spend_by_category[cat] = spend_by_category.get(cat, 0) + (p.get("sold_price") or 0)

    # Participation % over time — most recent 12 voting windows, oldest first,
    # each as (votes cast that window) / (current total voter count). Using
    # today's voter count as the denominator for past windows is an
    # approximation (the roster changes over time) but avoids reconstructing
    # historical roster snapshots the app was never designed to keep.
    voters_total = mongo.db.users.count_documents({"is_active": True, **VOTER_FILTER})
    windows = list(mongo.db.voting_windows.find({}).sort("created_at", -1).limit(12))
    participation_trend = []
    for w in reversed(windows):
        vote_count = mongo.db.votes.count_documents({"window_id": str(w["_id"])})
        participation_trend.append({
            "window_id": str(w["_id"]),
            "opens_at": format_ist(w["opens_at"]) if w.get("opens_at") else None,
            "votes_cast": vote_count,
            "participation_pct": round((vote_count / voters_total) * 100, 1) if voters_total else 0,
        })

    return jsonify({
        "attendance_trend": attendance_trend,
        "auction_spend_by_category": spend_by_category,
        "participation_trend": participation_trend,
    })


# ── Admin vote override ─────────────────────────────────────────────────────────
# Lets admin set or clear someone's vote directly — for the real-world case
# where a captain/player couldn't cast or fix their own vote in time (mobile
# issues, travel, work) and calls/messages admin instead. Deliberately not
# subject to the same-user-only, window-must-be-open, or revoke-deadline
# rules that guard the self-service routes in votes.py — an admin acting on
# someone's explicit request is a different trust boundary than that
# person's own account being used, and the whole point is to still work
# after those deadlines have passed. Every override is logged to
# vote_overrides for accountability, same pattern as password_resets above.

@admin_bp.route("/votes", methods=["POST"])
@admin_required
def admin_set_vote():
    """Body: { "user_id": "...", "slot_id": "...", "availability": "available" | "not_available" | "maybe" }"""
    acting_admin = get_current_user()
    data = request.get_json(silent=True) or {}
    user_id = data.get("user_id")
    slot_id = data.get("slot_id")
    availability = data.get("availability")

    if not user_id or not slot_id or availability not in ("available", "not_available", "maybe"):
        return jsonify({"error": "user_id, slot_id, and a valid availability are required"}), 400

    target = mongo.db.users.find_one({"_id": ObjectId(user_id), "is_active": True, **VOTER_FILTER})
    if not target:
        return jsonify({"error": "Voter not found"}), 404

    slot = mongo.db.match_slots.find_one({"_id": ObjectId(slot_id)})
    if not slot:
        return jsonify({"error": "Slot not found"}), 404

    window = _get_active_window(slot_id)
    if not window:
        return jsonify({"error": "No voting window has been configured for this match yet"}), 400

    existing = mongo.db.votes.find_one({
        "captain_id": user_id, "slot_id": slot_id, "window_id": str(window["_id"]),
    })
    old_availability = existing["availability"] if existing else None

    now = utcnow()
    mongo.db.votes.update_one(
        {"captain_id": user_id, "slot_id": slot_id, "window_id": str(window["_id"])},
        {
            "$set": {"availability": availability, "updated_at": now},
            "$setOnInsert": {"captain_id": user_id, "slot_id": slot_id,
                              "window_id": str(window["_id"]), "voted_at": now},
        },
        upsert=True,
    )
    mongo.db.vote_overrides.insert_one({
        "admin_id": str(acting_admin["_id"]),
        "admin_name": acting_admin["name"],
        "target_user_id": user_id,
        "target_user_name": target["name"],
        "slot_id": slot_id,
        "action": "set",
        "old_availability": old_availability,
        "new_availability": availability,
        "overridden_at": now,
    })
    log_action(acting_admin["_id"], "vote_override_set", "vote", f"{slot_id}:{user_id}",
               old_value={"availability": old_availability}, new_value={"availability": availability})
    return jsonify({"message": f"{target['name']}'s vote set to {availability}", "availability": availability})


@admin_bp.route("/votes/<slot_id>/<user_id>", methods=["DELETE"])
@admin_required
def admin_clear_vote(slot_id, user_id):
    acting_admin = get_current_user()
    target = mongo.db.users.find_one({"_id": ObjectId(user_id), "is_active": True, **VOTER_FILTER})
    if not target:
        return jsonify({"error": "Voter not found"}), 404

    window = _get_active_window(slot_id)
    if not window:
        return jsonify({"error": "No voting window has been configured for this match yet"}), 400

    existing = mongo.db.votes.find_one_and_delete({
        "captain_id": user_id, "slot_id": slot_id, "window_id": str(window["_id"]),
    })
    if not existing:
        return jsonify({"error": f"{target['name']} has no vote to clear for this match"}), 404

    mongo.db.vote_overrides.insert_one({
        "admin_id": str(acting_admin["_id"]),
        "admin_name": acting_admin["name"],
        "target_user_id": user_id,
        "target_user_name": target["name"],
        "slot_id": slot_id,
        "action": "clear",
        "old_availability": existing["availability"],
        "new_availability": None,
        "overridden_at": utcnow(),
    })
    log_action(acting_admin["_id"], "vote_override_clear", "vote", f"{slot_id}:{user_id}",
               old_value={"availability": existing["availability"]}, new_value=None)
    return jsonify({"message": f"{target['name']}'s vote cleared"})


# ── Captains management ────────────────────────────────────────────────────────

@admin_bp.route("/captains", methods=["GET"])
@admin_required
def list_captains():
    captains = list(mongo.db.users.find({"role": "captain", "is_active": True}).sort("name", 1))
    return jsonify([_user_to_dict(c) for c in captains])


@admin_bp.route("/captains", methods=["POST"])
@admin_required
def add_captain():
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    # No code typed → made from the name, same as for players.
    team_code = (data.get("team_code") or "").strip().upper() or (free_player_code(name) if name else "")
    # No typed password → a random one, shown to the admin once (never the
    # guessable login code).
    password = data.get("password") or new_password()

    if not name or not team_code:
        return jsonify({"error": "name and team_code are required"}), 400

    if mongo.db.users.find_one({"team_code": team_code}):
        return jsonify({"error": "Team code already exists"}), 409

    doc = {
        "name": name,
        "team_code": team_code,
        "password_hash": generate_password_hash(password),
        "role": "captain",
        "is_active": True,
        "matches_scheduled": 0,
        "matches_played": 0,
        "tournament_status": "not_played",
        "must_change_password": True,
        "created_at": utcnow(),
    }
    result = mongo.db.users.insert_one(doc)
    doc["_id"] = result.inserted_id
    log_action(get_jwt_identity(), "create", "captain", doc["_id"],
               new_value={"name": name, "team_code": team_code})
    return jsonify({
        "message": "Captain added",
        "captain": _user_to_dict(doc),
        "team_code": team_code,
        "password": password,
        "default_password": password,
    }), 201


@admin_bp.route("/captains/<captain_id>", methods=["PUT"])
@admin_required
def update_captain(captain_id):
    data = request.get_json(silent=True) or {}
    updates = {}
    password_changed = False
    if "name" in data:
        updates["name"] = data["name"].strip()
    if "team_name" in data:
        updates["team_name"] = data["team_name"].strip()
    # Optional — only used to pick which of email/SMS/WhatsApp channels
    # notify_event() (services/notifications.py) can reach this person on,
    # alongside Web Push which needs no contact info at all. Not backfilled
    # for existing accounts; admin fills these in per-person as needed.
    if "email" in data:
        updates["email"] = data["email"].strip() or None
    if "phone" in data:
        updates["phone"] = data["phone"].strip() or None
    if "is_active" in data:
        updates["is_active"] = bool(data["is_active"])
    if "password" in data and data["password"]:
        password_error = validate_password(data["password"])
        if password_error:
            return jsonify({"error": password_error}), 400
        updates["password_hash"] = generate_password_hash(data["password"])
        updates["must_change_password"] = True
        password_changed = True
    if "team_code" in data:
        new_code = data["team_code"].strip().upper()
        if mongo.db.users.find_one({"team_code": new_code, "_id": {"$ne": ObjectId(captain_id)}}):
            return jsonify({"error": "Team code already taken"}), 409
        updates["team_code"] = new_code
    if "batting_average" in data:
        try:
            updates["batting_average"] = _parse_average(data["batting_average"])
        except ValueError as e:
            return jsonify({"error": f"batting_average {e}"}), 400
    if "bowling_average" in data:
        try:
            updates["bowling_average"] = _parse_average(data["bowling_average"])
        except ValueError as e:
            return jsonify({"error": f"bowling_average {e}"}), 400
    if "strike_rate" in data:
        try:
            updates["strike_rate"] = _parse_average(data["strike_rate"])
        except ValueError as e:
            return jsonify({"error": f"strike_rate {e}"}), 400
    if "economy" in data:
        try:
            updates["economy"] = _parse_average(data["economy"])
        except ValueError as e:
            return jsonify({"error": f"economy {e}"}), 400
    if "matches_scheduled" in data:
        updates["matches_scheduled"] = max(0, int(data["matches_scheduled"]))
    if "matches_played" in data:
        updates["matches_played"] = max(0, int(data["matches_played"]))
    if "tournament_status" in data:
        valid = {"not_played", "in_progress", "qualified", "eliminated"}
        if data["tournament_status"] not in valid:
            return jsonify({"error": "Invalid tournament_status"}), 400
        updates["tournament_status"] = data["tournament_status"]
    if "auction_category" in data:
        if data["auction_category"] not in AUCTION_CATEGORIES:
            return jsonify({"error": f"auction_category must be one of {sorted(AUCTION_CATEGORIES)}"}), 400
        updates["auction_category"] = data["auction_category"]
    if "role" in data:
        if data["role"] not in ("captain", "player"):
            return jsonify({"error": "role must be 'captain' or 'player'"}), 400
        updates["role"] = data["role"]

    if not updates:
        return jsonify({"error": "No fields to update"}), 400

    mongo_update = {"$set": updates}
    if password_changed:
        # Same session-revocation mechanism as self-service change-password —
        # an admin-set password must kick out whatever session this captain
        # was already using just as thoroughly as changing it themselves would.
        mongo_update["$inc"] = {"token_version": 1}
    before = mongo.db.users.find_one({"_id": ObjectId(captain_id), "role": "captain"})
    refused = _refuse_if_admin_account(before)
    if refused:
        return refused
    result = mongo.db.users.update_one({"_id": ObjectId(captain_id), "role": "captain"}, mongo_update)
    if result.matched_count == 0:
        return jsonify({"error": "Captain not found"}), 404

    updated = mongo.db.users.find_one({"_id": ObjectId(captain_id)})
    # Never log password_hash — old/new snapshots are just the fields the
    # request actually touched, not raw hashes.
    logged_fields = {k: v for k, v in updates.items() if k != "password_hash"}
    log_action(get_jwt_identity(), "update", "captain", captain_id,
               old_value={k: before.get(k) for k in logged_fields} if before else None,
               new_value=logged_fields)
    return jsonify({"message": "Captain updated", "captain": _user_to_dict(updated)})


@admin_bp.route("/captains/<captain_id>", methods=["DELETE"])
@admin_only_required
def remove_captain(captain_id):
    result = mongo.db.users.update_one(
        {"_id": ObjectId(captain_id), "role": "captain"},
        {"$set": {"is_active": False}}
    )
    if result.matched_count == 0:
        return jsonify({"error": "Captain not found"}), 404
    log_action(get_jwt_identity(), "delete", "captain", captain_id,
               old_value={"is_active": True}, new_value={"is_active": False})
    return jsonify({"message": "Captain deactivated"})


@admin_bp.route("/captains/<captain_id>/reset-device", methods=["POST"])
@admin_only_required
def reset_captain_device(captain_id):
    # Clears the bound device so the captain's next login registers whatever
    # phone/browser they use then — for a lost/replaced phone, not a way
    # around the lock for anyone but the account owner going forward.
    result = mongo.db.users.update_one(
        {"_id": ObjectId(captain_id), "role": "captain"},
        {"$unset": {"device_id": ""}}
    )
    if result.matched_count == 0:
        return jsonify({"error": "Captain not found"}), 404
    return jsonify({"message": "Device reset — next login will register a new device"})


@admin_bp.route("/captains/<captain_id>/reset-password", methods=["POST"])
@admin_required
def reset_captain_password(captain_id):
    return _reset_password(captain_id, "captain")


@admin_bp.route("/captains/<captain_id>/attendance/increment", methods=["POST"])
@admin_required
def increment_captain_attendance(captain_id):
    return _increment_attendance(captain_id, "captain")


# ── Players management ──────────────────────────────────────────────────────────

@admin_bp.route("/players", methods=["GET"])
@admin_required
def list_players():
    # Captains are players too — they need the chance to vote even on a
    # weekend their own team has no match scheduled — so this roster is
    # everyone who can cast an availability vote, not just the dedicated
    # player-only accounts.
    #
    # No pagination: returns the full roster in one response. Fine at ~54
    # voters; if the roster grows well past that, add limit/offset params
    # here (and to /attendance below) plus matching frontend fetch changes
    # before this becomes a real payload-size problem — deliberately deferred
    # rather than built speculatively.
    # ?inactive=1 lists removed people instead, so an admin can bring them back.
    if request.args.get("inactive"):
        gone = mongo.db.users.find({"is_active": False, **VOTER_FILTER}).sort("name", 1)
        return jsonify([_user_to_dict(p) for p in gone])
    players = list(mongo.db.users.find(
        {"is_active": True, **VOTER_FILTER}
    ).sort("name", 1))
    next_slot, avail_map = next_match_context()
    match_label = next_match_label(next_slot)
    result = []
    for p in players:
        d = _user_to_dict(p, next_match_available=avail_map.get(str(p["_id"]), False))
        d["next_match_label"] = match_label
        result.append(d)
    return jsonify(result)


# ── Knockout attendance (reference-only — nothing else in the app reads or
# enforces these fields; admin tracks them to pick knockout lineups once
# league matches are done). attendance_count and total_matches_organized are
# both *derived* from league_matches (below) — admin records each match and
# checks off who actually showed up, rather than retyping running totals by
# hand for 57 people after every match. knockout_eligible is the one field
# that stays a manual, admin-editable override (see "Auto-Mark Top N" on the
# frontend, which pre-fills it from the computed ranking but never silently
# re-overwrites a hand-adjusted value on a later load). ─────────────────────

ATTENDANCE_SETTINGS_ID = "attendance"


def _attendance_settings():
    doc = mongo.db.settings.find_one({"_id": ATTENDANCE_SETTINGS_ID})
    return {
        "total_matches_organized": mongo.db.league_matches.count_documents({}),
        "knockout_cutoff": doc.get("knockout_cutoff", 14) if doc else 14,
    }


def _attendance_counts():
    """{voter_id_str: number of recorded matches they attended}."""
    counts = {}
    for match in mongo.db.league_matches.find({}, {"attendee_ids": 1}):
        for voter_id in match.get("attendee_ids", []):
            counts[voter_id] = counts.get(voter_id, 0) + 1
    return counts


@admin_bp.route("/attendance", methods=["GET"])
@admin_required
def list_attendance():
    # Same no-pagination tradeoff as list_players() above — deferred, not
    # forgotten.
    voters = list(mongo.db.users.find(
        {"is_active": True, **VOTER_FILTER}
    ).sort("name", 1))
    counts = _attendance_counts()

    voter_dicts = []
    for v in voters:
        d = _user_to_dict(v)
        d["attendance_count"] = counts.get(str(v["_id"]), 0)
        voter_dicts.append(d)

    return jsonify({
        "voters": voter_dicts,
        "settings": _attendance_settings(),
    })


@admin_bp.route("/attendance/settings", methods=["PUT"])
@admin_required
def update_attendance_settings():
    data = request.get_json(silent=True) or {}

    cutoff = data.get("knockout_cutoff")
    if not isinstance(cutoff, int) or isinstance(cutoff, bool) or cutoff < 0:
        return jsonify({"error": "knockout_cutoff must be a non-negative integer"}), 400

    mongo.db.settings.update_one(
        {"_id": ATTENDANCE_SETTINGS_ID},
        {"$set": {"knockout_cutoff": cutoff}},
        upsert=True,
    )
    return jsonify({"message": "Settings updated", "settings": _attendance_settings()})


@admin_bp.route("/attendance", methods=["PUT"])
@admin_required
def update_attendance():
    data = request.get_json(silent=True) or {}
    updates = data.get("updates")
    if not isinstance(updates, list) or not updates:
        return jsonify({"error": "updates must be a non-empty list"}), 400

    ops = []
    for entry in updates:
        user_id = entry.get("id")
        if not user_id or not ObjectId.is_valid(user_id):
            return jsonify({"error": f"Invalid id: {user_id!r}"}), 400

        voter = mongo.db.users.find_one({"_id": ObjectId(user_id), "is_active": True, **VOTER_FILTER})
        if not voter:
            return jsonify({"error": f"{user_id} is not part of the voter roster"}), 400

        knockout_eligible = entry.get("knockout_eligible")
        if not isinstance(knockout_eligible, bool):
            return jsonify({"error": f"{voter['name']}: knockout_eligible must be true or false"}), 400

        ops.append(UpdateOne(
            {"_id": voter["_id"]},
            {"$set": {"knockout_eligible": knockout_eligible}},
        ))

    result = mongo.db.users.bulk_write(ops)
    return jsonify({"message": "Attendance updated", "modified_count": result.modified_count})


# ── Suggest attendance from votes — closes the gap where the "+1" button
# above has zero relationship to who actually said they'd show up. Recurring
# slots don't carry their own per-occurrence history (their calendar date is
# always "whichever Sat/Sun is next", recomputed live -- see
# get_next_match_slot in time_utils.py), so there's no single "last match"
# to auto-detect safely across a weekend boundary; admin picks which slot's
# votes to credit from instead, same explicit-picker pattern already used on
# Voting Windows and Auction. attendance_credits records exactly which
# (user, slot, window) triples have already been credited, so re-running
# this for the same match after admin double-clicks or comes back later is a
# safe no-op instead of double-counting.

def _latest_window_for_slot(slot_id):
    """Most recent voting window ever set for this slot, active or not --
    unlike _get_active_window, this still finds a slot's window once admin
    has opened a newer one for its next occurrence, which is exactly the
    state attendance-crediting needs to look back at (the match already
    happened, so its window is likely deactivated by the time anyone gets
    around to marking who showed up)."""
    return mongo.db.voting_windows.find_one({"slot_id": slot_id}, sort=[("created_at", -1)])


def _attendance_suggest_candidates(slot_id):
    """(slot, window, candidates) shared by both routes below so the preview
    and the apply can never disagree about who's eligible. candidates is
    every active voter who voted "available" for the slot's latest window,
    each flagged with whether they've already been credited for that exact
    match instance."""
    slot = mongo.db.match_slots.find_one({"_id": ObjectId(slot_id)})
    if not slot:
        return None, None, []
    window = _latest_window_for_slot(slot_id)
    if not window:
        return slot, None, []

    window_id = str(window["_id"])
    available_ids = {
        v["captain_id"] for v in mongo.db.votes.find(
            {"slot_id": slot_id, "window_id": window_id, "availability": "available"}
        )
    }
    if not available_ids:
        return slot, window, []

    already_credited = {
        c["user_id"] for c in mongo.db.attendance_credits.find(
            {"slot_id": slot_id, "window_id": window_id, "user_id": {"$in": list(available_ids)}}
        )
    }
    voters = {str(u["_id"]): u for u in mongo.db.users.find(
        {"_id": {"$in": [ObjectId(i) for i in available_ids]}, "is_active": True, **VOTER_FILTER}
    )}
    candidates = [
        {"id": uid, "name": voters[uid]["name"], "team_code": voters[uid]["team_code"],
         "already_credited": uid in already_credited}
        for uid in available_ids if uid in voters
    ]
    candidates.sort(key=lambda c: c["name"].lower())
    return slot, window, candidates


@admin_bp.route("/attendance/suggest", methods=["GET"])
@admin_required
def suggest_attendance():
    slot_id = request.args.get("slot_id")
    if not slot_id or not ObjectId.is_valid(slot_id):
        return jsonify({"error": "Valid slot_id is required"}), 400

    slot, window, candidates = _attendance_suggest_candidates(slot_id)
    if not slot:
        return jsonify({"error": "Slot not found"}), 404

    return jsonify({
        "slot": _slot_to_dict(slot),
        "window": _window_info(window) if window else None,
        "candidates": candidates,
        "eligible_count": sum(1 for c in candidates if not c["already_credited"]),
    })


@admin_bp.route("/attendance/suggest/apply", methods=["POST"])
@admin_required
def apply_suggested_attendance():
    data = request.get_json(silent=True) or {}
    slot_id = data.get("slot_id")
    if not slot_id or not ObjectId.is_valid(slot_id):
        return jsonify({"error": "Valid slot_id is required"}), 400

    slot, window, candidates = _attendance_suggest_candidates(slot_id)
    if not slot:
        return jsonify({"error": "Slot not found"}), 404
    if not window:
        return jsonify({"error": "No voting window has ever been set for this match"}), 400

    to_credit = [c for c in candidates if not c["already_credited"]]
    if not to_credit:
        return jsonify({
            "message": "Nothing to credit — everyone who voted available is already marked present",
            "credited_count": 0,
        })

    acting_admin = get_current_user()
    window_id = str(window["_id"])
    now = utcnow()
    credited_names = []
    for c in to_credit:
        user = mongo.db.users.find_one({"_id": ObjectId(c["id"])})
        if not user:
            continue
        matches_present = (user.get("matches_present") or 0) + 1
        total_matches = (user.get("total_matches") or 0) + 1
        mongo.db.users.update_one(
            {"_id": user["_id"]},
            {"$set": {
                "matches_present": matches_present,
                "total_matches": total_matches,
                "attendance_percentage": round(matches_present / total_matches * 100, 2),
            }},
        )
        mongo.db.attendance_credits.insert_one({
            "user_id": c["id"], "slot_id": slot_id, "window_id": window_id,
            "credited_by": str(acting_admin["_id"]), "credited_at": now,
        })
        credited_names.append(user["name"])

    return jsonify({
        "message": f"Credited attendance for {len(credited_names)} player(s) who voted available",
        "credited_count": len(credited_names),
        "credited_names": credited_names,
    })


# ── League matches — one document per completed match, admin checks off who
# actually attended; attendance_count/total_matches_organized above are both
# derived from these. ───────────────────────────────────────────────────────

def _match_to_dict(m):
    return {
        "id": str(m["_id"]),
        "label": m.get("label", ""),
        "match_date": m.get("match_date"),
        "attendee_ids": m.get("attendee_ids", []),
        "attendee_count": len(m.get("attendee_ids", [])),
        "created_at": format_ist(m.get("created_at")),
    }


@admin_bp.route("/attendance/matches", methods=["GET"])
@admin_required
def list_league_matches():
    matches = list(mongo.db.league_matches.find({}).sort("created_at", 1))
    return jsonify([_match_to_dict(m) for m in matches])


@admin_bp.route("/attendance/matches", methods=["POST"])
@admin_required
def add_league_match():
    data = request.get_json(silent=True) or {}
    match_date = (data.get("match_date") or "").strip() or None

    label = (data.get("label") or "").strip()
    if not label:
        existing = mongo.db.league_matches.count_documents({})
        label = f"Match {existing + 1}"

    doc = {
        "label": label,
        "match_date": match_date,
        "attendee_ids": [],
        "created_at": utcnow(),
    }
    result = mongo.db.league_matches.insert_one(doc)
    doc["_id"] = result.inserted_id
    return jsonify({"message": "Match added", "match": _match_to_dict(doc)}), 201


@admin_bp.route("/attendance/matches/<match_id>", methods=["PUT"])
@admin_required
def update_league_match(match_id):
    if not ObjectId.is_valid(match_id):
        return jsonify({"error": "Invalid match id"}), 400
    match = mongo.db.league_matches.find_one({"_id": ObjectId(match_id)})
    if not match:
        return jsonify({"error": "Match not found"}), 404

    data = request.get_json(silent=True) or {}
    attendee_ids = data.get("attendee_ids")
    if not isinstance(attendee_ids, list):
        return jsonify({"error": "attendee_ids must be a list"}), 400

    for voter_id in attendee_ids:
        if not ObjectId.is_valid(voter_id):
            return jsonify({"error": f"Invalid id: {voter_id!r}"}), 400
        if not mongo.db.users.find_one({"_id": ObjectId(voter_id), "is_active": True, **VOTER_FILTER}):
            return jsonify({"error": f"{voter_id} is not part of the voter roster"}), 400

    mongo.db.league_matches.update_one(
        {"_id": match["_id"]}, {"$set": {"attendee_ids": attendee_ids}}
    )
    updated = mongo.db.league_matches.find_one({"_id": match["_id"]})
    return jsonify({"message": "Match attendance updated", "match": _match_to_dict(updated)})


@admin_bp.route("/attendance/matches/<match_id>", methods=["DELETE"])
@admin_required
def remove_league_match(match_id):
    if not ObjectId.is_valid(match_id):
        return jsonify({"error": "Invalid match id"}), 400
    result = mongo.db.league_matches.delete_one({"_id": ObjectId(match_id)})
    if result.deleted_count == 0:
        return jsonify({"error": "Match not found"}), 404
    return jsonify({"message": "Match removed"})


@admin_bp.route("/players", methods=["POST"])
@admin_required
def add_player():
    """Body: {"name", "auction_category"?, "team_code"?}. The login code is
    made from the name when not given, and the password is always random —
    returned once in the response (password / default_password) for the
    admin to copy, stored only as a hash, never logged."""
    data = request.get_json(silent=True) or {}
    name = " ".join((data.get("name") or "").split())
    team_code = (data.get("team_code") or "").strip().upper()
    if not name:
        return jsonify({"error": "name is required"}), 400

    category = data.get("auction_category") or None
    if category and category not in AUCTION_CATEGORIES:
        return jsonify({"error": f"auction_category must be one of {sorted(AUCTION_CATEGORIES)}"}), 400

    if team_code and mongo.db.users.find_one({"team_code": team_code}):
        return jsonify({"error": "Player code already exists"}), 409

    try:
        doc, password = create_player(name, category=category, team_code=team_code or None,
                                      created_by=get_jwt_identity())
    except DuplicateKeyError:
        return jsonify({"error": "Player code already exists"}), 409
    log_action(get_jwt_identity(), "create", "player", doc["_id"],
               new_value={"name": name, "team_code": doc["team_code"]})
    return jsonify({
        "message": "Player added",
        "player": _user_to_dict(doc),
        "team_code": doc["team_code"],
        "password": password,
        "default_password": password,
    }), 201


@admin_bp.route("/players/<player_id>", methods=["PUT"])
@admin_required
def update_player(player_id):
    data = request.get_json(silent=True) or {}
    updates = {}
    password_changed = False
    if "name" in data:
        updates["name"] = data["name"].strip()
    if "is_active" in data:
        updates["is_active"] = bool(data["is_active"])
    if "password" in data and data["password"]:
        password_error = validate_password(data["password"])
        if password_error:
            return jsonify({"error": password_error}), 400
        updates["password_hash"] = generate_password_hash(data["password"])
        updates["must_change_password"] = True
        password_changed = True
    if "team_code" in data:
        new_code = data["team_code"].strip().upper()
        if mongo.db.users.find_one({"team_code": new_code, "_id": {"$ne": ObjectId(player_id)}}):
            return jsonify({"error": "Player code already taken"}), 409
        updates["team_code"] = new_code
    if "batting_average" in data:
        try:
            updates["batting_average"] = _parse_average(data["batting_average"])
        except ValueError as e:
            return jsonify({"error": f"batting_average {e}"}), 400
    if "bowling_average" in data:
        try:
            updates["bowling_average"] = _parse_average(data["bowling_average"])
        except ValueError as e:
            return jsonify({"error": f"bowling_average {e}"}), 400
    if "strike_rate" in data:
        try:
            updates["strike_rate"] = _parse_average(data["strike_rate"])
        except ValueError as e:
            return jsonify({"error": f"strike_rate {e}"}), 400
    if "economy" in data:
        try:
            updates["economy"] = _parse_average(data["economy"])
        except ValueError as e:
            return jsonify({"error": f"economy {e}"}), 400
    if "auction_category" in data:
        if data["auction_category"] not in AUCTION_CATEGORIES:
            return jsonify({"error": f"auction_category must be one of {sorted(AUCTION_CATEGORIES)}"}), 400
        updates["auction_category"] = data["auction_category"]
    if "team_name" in data:
        updates["team_name"] = data["team_name"].strip()
    if "email" in data:
        updates["email"] = data["email"].strip() or None
    if "phone" in data:
        updates["phone"] = data["phone"].strip() or None
    if "role" in data:
        # Promotes an existing player to captain (or the reverse) in place —
        # keeps their real login (team_code/password) untouched, unlike creating
        # a brand-new captain record under a different code.
        if data["role"] not in ("captain", "player"):
            return jsonify({"error": "role must be 'captain' or 'player'"}), 400
        updates["role"] = data["role"]

    if not updates:
        return jsonify({"error": "No fields to update"}), 400

    mongo_update = {"$set": updates}
    if password_changed:
        mongo_update["$inc"] = {"token_version": 1}
    before = mongo.db.users.find_one({"_id": ObjectId(player_id)})
    refused = _refuse_if_admin_account(before)
    if refused:
        return refused
    result = mongo.db.users.update_one(
        {"_id": ObjectId(player_id), "$or": [{"role": "player"}, ADMIN_VOTER_FILTER]},
        mongo_update,
    )
    if result.matched_count == 0:
        return jsonify({"error": "Player not found"}), 404

    updated = mongo.db.users.find_one({"_id": ObjectId(player_id)})
    logged_fields = {k: v for k, v in updates.items() if k != "password_hash"}
    log_action(get_jwt_identity(), "update", "player", player_id,
               old_value={k: before.get(k) for k in logged_fields} if before else None,
               new_value=logged_fields)
    return jsonify({"message": "Player updated", "player": _user_to_dict(updated)})


@admin_bp.route("/players/<player_id>", methods=["DELETE"])
@admin_only_required
def remove_player(player_id):
    result = mongo.db.users.update_one(
        {"_id": ObjectId(player_id), "role": "player"},
        {"$set": {"is_active": False}}
    )
    if result.matched_count == 0:
        return jsonify({"error": "Player not found"}), 404
    log_action(get_jwt_identity(), "delete", "player", player_id,
               old_value={"is_active": True}, new_value={"is_active": False})
    return jsonify({"message": "Player deactivated"})


@admin_bp.route("/players/<player_id>/reset-device", methods=["POST"])
@admin_only_required
def reset_player_device(player_id):
    result = mongo.db.users.update_one(
        {"_id": ObjectId(player_id), "role": "player"},
        {"$unset": {"device_id": ""}}
    )
    if result.matched_count == 0:
        return jsonify({"error": "Player not found"}), 404
    return jsonify({"message": "Device reset — next login will register a new device"})


@admin_bp.route("/players/<player_id>/reset-password", methods=["POST"])
@admin_required
def reset_player_password(player_id):
    return _reset_password(player_id, "player")


@admin_bp.route("/players/<player_id>/attendance/increment", methods=["POST"])
@admin_required
def increment_player_attendance(player_id):
    return _increment_attendance(player_id, "player")


# ── Ad-hoc match slots ───────────────────────────────────────────────────────────
# The 4 recurring weekend slots are seeded once (backend/scripts/seed.py) and never
# created at runtime. These two endpoints let admin add a one-off dated slot (e.g.
# a public holiday or a weather-driven date) on top of those — everything else
# (windows, voting, summaries, exports) already queries match_slots generically,
# so a new slot just shows up everywhere those already iterate the collection.

@admin_bp.route("/slots", methods=["POST"])
@admin_required
def add_slot():
    data = request.get_json(silent=True) or {}
    match_date = (data.get("match_date") or "").strip()
    day = (data.get("day") or "").strip()
    time_of_day = (data.get("time_of_day") or "").strip()
    description = (data.get("description") or "").strip()
    # Plain 24h "HH:MM" from the frontend's <input type="time"> -- kept
    # separate from match_time (the display headline) on purpose. Before
    # this, match_time did double duty as both the parseable start time AND
    # the free-text headline, so a real "start – end" range could never
    # both display correctly and parse correctly at the same time (see
    # match_datetime_for_slot). start_time/end_time are the source of
    # truth for timing; match_time stays a pure display string.
    start_time = (data.get("start_time") or "").strip()
    end_time = (data.get("end_time") or "").strip()

    if not match_date or not day or not time_of_day:
        return jsonify({"error": "match_date, day and time_of_day are required"}), 400

    try:
        datetime.fromisoformat(match_date)
    except ValueError:
        return jsonify({"error": "match_date must be an ISO date, e.g. 2026-08-15"}), 400

    def _to_12h_display(value):
        try:
            return datetime.strptime(value, "%H:%M").strftime("%I:%M %p")
        except ValueError:
            return value  # unexpected format -- show whatever was sent rather than hard-failing

    start_display = _to_12h_display(start_time) if start_time else ""
    end_display = _to_12h_display(end_time) if end_time else ""
    if start_display and end_display:
        match_time_display = f"{start_display} – {end_display}"
    elif start_display:
        match_time_display = start_display
    else:
        # No real start time given -- SlotCard.jsx already prefers match_time
        # over time_of_day for its bold headline, so e.g. "Independence Day
        # Match" displays instead of just "Morning" for a holiday match with
        # no specific kickoff time worth parsing.
        match_time_display = description or time_of_day

    last_slot = mongo.db.match_slots.find_one(sort=[("slot_number", -1)])
    next_number = (last_slot["slot_number"] + 1) if last_slot else 1

    doc = {
        "slot_number": next_number,
        "day": day,
        "time_of_day": time_of_day,
        "match_time": match_time_display,
        "start_time": start_time or None,
        "end_time": end_time or None,
        "description": description,
        "match_date": match_date,
        "is_adhoc": True,
        "is_active": True,
        "created_at": utcnow(),
    }
    result = mongo.db.match_slots.insert_one(doc)
    doc["_id"] = result.inserted_id
    return jsonify({"message": "Ad-hoc match added", "slot": _slot_to_dict(doc)}), 201


@admin_bp.route("/slots/<slot_id>", methods=["DELETE"])
@admin_required
def remove_slot(slot_id):
    result = mongo.db.match_slots.update_one(
        {"_id": ObjectId(slot_id), "is_adhoc": True},
        {"$set": {"is_active": False}}
    )
    if result.matched_count == 0:
        return jsonify({"error": "Ad-hoc match not found (only ad-hoc matches can be removed)"}), 404
    return jsonify({"message": "Ad-hoc match removed"})


# One-off date override for a recurring slot's current week -- e.g. the usual
# Saturday Morning match moves to a different actual date this week. Only
# applies to the 4 fixed slots; ad-hoc slots already have their own explicit
# match_date from add_slot and shouldn't have two competing date fields.
@admin_bp.route("/slots/<slot_id>/date", methods=["POST"])
@admin_required
def set_slot_date_override(slot_id):
    slot = mongo.db.match_slots.find_one({"_id": ObjectId(slot_id)})
    if not slot:
        return jsonify({"error": "Slot not found"}), 404
    if slot.get("is_adhoc"):
        return jsonify({"error": "Ad-hoc matches already have an explicit date — edit isn't needed here"}), 400

    data = request.get_json(silent=True) or {}
    match_date = data.get("match_date")

    if match_date is None:
        mongo.db.match_slots.update_one({"_id": slot["_id"]}, {"$unset": {"date_override": ""}})
        updated = mongo.db.match_slots.find_one({"_id": slot["_id"]})
        return jsonify({"message": "Date override cleared", "slot": _slot_to_dict(updated)})

    match_date = str(match_date).strip()
    try:
        datetime.fromisoformat(match_date)
    except ValueError:
        return jsonify({"error": "match_date must be an ISO date, e.g. 2026-08-15"}), 400

    natural = get_match_weekend_dates().get(slot.get("day", "").lower())
    if not natural:
        return jsonify({"error": f"Can't resolve the natural weekend date for day={slot.get('day')!r}"}), 400

    mongo.db.match_slots.update_one(
        {"_id": slot["_id"]},
        {"$set": {"date_override": {"date": match_date, "week_of": natural.isoformat()}}},
    )
    updated = mongo.db.match_slots.find_one({"_id": slot["_id"]})
    return jsonify({"message": "Date override set", "slot": _slot_to_dict(updated)})


# ── Voting window management (per match slot) ──────────────────────────────────

@admin_bp.route("/window", methods=["GET"])
@admin_required
def get_window():
    slots = list(mongo.db.match_slots.find({"is_active": {"$ne": False}}).sort("slot_number", 1))
    windows = []
    for slot in slots:
        sid = str(slot["_id"])

        # Once a match's actual start time has passed, it drops off the
        # Window Dashboard entirely -- mainly matters for ad-hoc slots with a
        # fixed one-time date; recurring slots self-correct weekly via
        # get_match_weekend_dates() and only ever hit this at the moment of
        # rollover. Undeterminable (None) fails open -- never hide something
        # we can't confirm has actually passed.
        match_start = match_datetime_for_slot(slot)
        if match_start and utcnow() > match_start:
            continue

        window = _get_active_window(sid)
        window_info = _window_info(window) if window else None
        if window_info:
            linked_auction = mongo.db.auctions.find_one(
                {"window_id": str(window["_id"])}, sort=[("created_at", -1)]
            )
            window_info["status"] = _window_status(window, window_info, linked_auction)
            window_info["auction_id"] = str(linked_auction["_id"]) if linked_auction else None

            # Cancelled and fully-auctioned matches are done -- a cancelled
            # match won't reopen and a completed auction can't be re-run
            # against this same window -- so they drop off the dashboard
            # immediately rather than waiting for match_start to also pass.
            # "closed" (voting ended, no auction yet) deliberately stays
            # visible: that's exactly the state admin needs to click into to
            # set up the auction, so hiding it would break that workflow.
            if window_info["status"] in ("cancelled", "auction_completed"):
                continue

        suggested = suggested_window_for_slot(slot)
        slot_dict = _slot_to_dict(slot)
        slot_dict["weather"] = get_forecast_for_slot(slot)
        slot_dict["match_starts_at_iso"] = to_iso_utc(match_start) if match_start else None

        windows.append({
            "slot": slot_dict,
            "window": window_info,
            "suggested": {
                "opens_at": suggested["opens_at_display"],
                "closes_at": suggested["closes_at_display"],
                "opens_at_iso": suggested["opens_at_ist_iso"],
                "closes_at_iso": suggested["closes_at_ist_iso"],
            } if suggested else None,
        })
    return jsonify({"windows": windows})


@admin_bp.route("/window", methods=["POST"])
@admin_required
def set_window():
    """
    Body: { "slot_id": "...", "opens_at": "2024-06-06T12:30:00", "closes_at": "2024-06-07T14:30:00" }
    Datetimes treated as IST.
    """
    data = request.get_json(silent=True) or {}
    slot_id = data.get("slot_id")
    if not slot_id or not mongo.db.match_slots.find_one({"_id": ObjectId(slot_id)}):
        return jsonify({"error": "Valid slot_id is required"}), 400

    try:
        opens_str = data["opens_at"]
        closes_str = data["closes_at"]
        opens_naive = datetime.fromisoformat(opens_str)
        closes_naive = datetime.fromisoformat(closes_str)
        opens_at = IST.localize(opens_naive).astimezone(pytz.utc).replace(tzinfo=None)
        closes_at = IST.localize(closes_naive).astimezone(pytz.utc).replace(tzinfo=None)
    except (KeyError, ValueError) as e:
        return jsonify({"error": f"Invalid datetime: {e}"}), 400

    if opens_at >= closes_at:
        return jsonify({"error": "opens_at must be before closes_at"}), 400

    # Deactivate previous windows for this slot only
    mongo.db.voting_windows.update_many({"slot_id": slot_id}, {"$set": {"is_active": False}})
    result = mongo.db.voting_windows.insert_one({
        "slot_id": slot_id,
        "opens_at": opens_at,
        "closes_at": closes_at,
        "is_active": True,
        "created_at": utcnow(),
    })
    return jsonify({
        "message": "Voting window set",
        "window_id": str(result.inserted_id),
        "opens_at": format_ist(opens_at),
        "closes_at": format_ist(closes_at),
    }), 201


@admin_bp.route("/window/close", methods=["POST"])
@admin_only_required
def close_window_early():
    data = request.get_json(silent=True) or {}
    slot_id = data.get("slot_id")
    if not slot_id:
        return jsonify({"error": "slot_id is required"}), 400

    window = _get_active_window(slot_id)
    if not window:
        return jsonify({"error": "No active window to close for this slot"}), 404
    now = utcnow()
    mongo.db.voting_windows.update_one(
        {"_id": window["_id"]},
        {"$set": {"closes_at": now, "closed_early": True}}
    )
    return jsonify({"message": "Voting window closed early"})


# Cancel this week's match outright (e.g. not enough players) -- distinct
# from "Close Early", which only stops voting; a cancelled match is called
# off. Scoped to the current window only, not the recurring slot, so next
# week's fresh window (from set_window) starts uncancelled automatically --
# no separate "uncancel" endpoint needed.
@admin_bp.route("/window/cancel", methods=["POST"])
@admin_required
def cancel_window():
    data = request.get_json(silent=True) or {}
    slot_id = data.get("slot_id")
    reason = (data.get("reason") or "").strip()
    if not slot_id:
        return jsonify({"error": "slot_id is required"}), 400
    if not reason:
        return jsonify({"error": "A cancellation reason is required"}), 400

    window = _get_active_window(slot_id)
    if not window:
        return jsonify({"error": "No active window to cancel for this slot"}), 404
    if window.get("is_cancelled"):
        return jsonify({"error": "This match is already cancelled"}), 400

    in_progress_auction = mongo.db.auctions.find_one({
        "window_id": str(window["_id"]), "status": {"$in": ["pending", "active"]},
    })
    if in_progress_auction:
        return jsonify({"error": "An auction is already in progress for this match — close it first"}), 409

    now = utcnow()
    mongo.db.voting_windows.update_one(
        {"_id": window["_id"]},
        {"$set": {"is_cancelled": True, "cancel_reason": reason, "cancelled_at": now, "closes_at": now}}
    )
    return jsonify({"message": "Match cancelled"})


# ── Export ─────────────────────────────────────────────────────────────────────

def _votes_for_current_windows(slots):
    slot_windows = {str(s["_id"]): _get_active_window(str(s["_id"])) for s in slots}
    if not any(slot_windows.values()):
        return []
    return list(mongo.db.votes.find({
        "$or": [
            {"slot_id": sid, "window_id": str(w["_id"])}
            for sid, w in slot_windows.items() if w
        ]
    }))


@admin_bp.route("/export/csv", methods=["GET"])
@admin_required
def export_csv():
    captains = list(mongo.db.users.find({"is_active": True, **VOTER_FILTER}).sort("name", 1))
    slots = list(mongo.db.match_slots.find({"is_active": {"$ne": False}}).sort("slot_number", 1))
    votes = _votes_for_current_windows(slots)

    csv_data = build_csv_report(captains, slots, votes)
    response = make_response(csv_data)
    response.headers["Content-Type"] = "text/csv"
    response.headers["Content-Disposition"] = (
        f"attachment; filename=bcc-cvote-availability-{utcnow().strftime('%Y%m%d')}.csv"
    )
    return response


@admin_bp.route("/export/excel", methods=["GET"])
@admin_required
def export_excel():
    import openpyxl
    from openpyxl.styles import PatternFill, Font, Alignment, Border, Side
    from openpyxl.utils import get_column_letter

    captains = list(mongo.db.users.find({"is_active": True, **VOTER_FILTER}).sort("name", 1))
    slots = list(mongo.db.match_slots.find({"is_active": {"$ne": False}}).sort("slot_number", 1))
    votes = _votes_for_current_windows(slots)
    vote_map = {(v["captain_id"], v["slot_id"]): v["availability"] for v in votes}

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Availability"

    # Fills
    green  = PatternFill("solid", fgColor="C6EFCE")
    red    = PatternFill("solid", fgColor="FFC7CE")
    yellow = PatternFill("solid", fgColor="FFEB9C")
    grey   = PatternFill("solid", fgColor="EFEFEF")
    navy   = PatternFill("solid", fgColor="1E3A5F")

    bold_white = Font(bold=True, color="FFFFFF")
    bold       = Font(bold=True)
    center     = Alignment(horizontal="center", vertical="center")
    thin = Border(
        left=Side(style="thin"), right=Side(style="thin"),
        top=Side(style="thin"), bottom=Side(style="thin"),
    )

    # Header row
    headers = ["#", "Captain", "Team Name", "Team Code"] + [
        f"{s['day']}\n{s.get('match_time', s['time_of_day'])}" for s in slots
    ] + ["Total Available"]
    for col, h in enumerate(headers, 1):
        cell = ws.cell(row=1, column=col, value=h)
        cell.fill = navy
        cell.font = bold_white
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = thin
    ws.row_dimensions[1].height = 36

    # Data rows
    avail_map = {
        "available":     ("✅ Available",     green),
        "not_available": ("❌ Not Available", red),
        "maybe":         ("🤔 Maybe",         yellow),
        None:            ("—",               grey),
    }

    for row_idx, captain in enumerate(captains, 2):
        cid = str(captain["_id"])
        avail_count = 0
        ws.cell(row=row_idx, column=1, value=row_idx - 1).alignment = center
        ws.cell(row=row_idx, column=2, value=captain["name"]).font = bold
        ws.cell(row=row_idx, column=3, value=captain.get("team_name", ""))
        ws.cell(row=row_idx, column=4, value=captain["team_code"]).alignment = center

        for col_idx, slot in enumerate(slots, 5):
            sid = str(slot["_id"])
            avail = vote_map.get((cid, sid))
            label, fill = avail_map.get(avail, avail_map[None])
            cell = ws.cell(row=row_idx, column=col_idx, value=label)
            cell.fill = fill
            cell.alignment = center
            cell.border = thin
            if avail == "available":
                avail_count += 1

        total_cell = ws.cell(row=row_idx, column=5 + len(slots), value=avail_count)
        total_cell.alignment = center
        total_cell.font = bold
        total_cell.border = thin

        for col in range(1, 5):
            ws.cell(row=row_idx, column=col).border = thin

    # Column widths
    ws.column_dimensions["A"].width = 5
    ws.column_dimensions["B"].width = 18
    ws.column_dimensions["C"].width = 24
    ws.column_dimensions["D"].width = 10
    for i in range(len(slots)):
        ws.column_dimensions[get_column_letter(5 + i)].width = 18
    ws.column_dimensions[get_column_letter(5 + len(slots))].width = 16

    # Summary row
    sum_row = len(captains) + 2
    ws.cell(row=sum_row, column=1, value="").fill = grey
    ws.cell(row=sum_row, column=2, value="AVAILABLE COUNT").font = bold
    ws.cell(row=sum_row, column=3, value="").fill = grey
    ws.cell(row=sum_row, column=4, value="").fill = grey
    for col_idx, slot in enumerate(slots, 5):
        sid = str(slot["_id"])
        count = sum(1 for v in votes if v["slot_id"] == sid and v["availability"] == "available")
        cell = ws.cell(row=sum_row, column=col_idx, value=count)
        cell.font = bold
        cell.alignment = center
        cell.fill = green
        cell.border = thin

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    filename = f"BCC-Availability-{utcnow().strftime('%Y%m%d')}.xlsx"
    return send_file(buf, mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                     as_attachment=True, download_name=filename)


@admin_bp.route("/export/available-players", methods=["GET"])
@admin_required
def export_available_players():
    """
    One sheet per match slot, listing just the players who voted "available" —
    a ready-to-use roster for picking teams/lineups, instead of the full
    everyone-x-every-status grid in /export/excel.
    """
    import openpyxl
    from openpyxl.styles import PatternFill, Font, Alignment, Border, Side

    voters = {str(u["_id"]): u for u in mongo.db.users.find(
        {"is_active": True, **VOTER_FILTER}
    )}
    slots = list(mongo.db.match_slots.find({"is_active": {"$ne": False}}).sort("slot_number", 1))
    votes = _votes_for_current_windows(slots)

    navy = PatternFill("solid", fgColor="1E3A5F")
    gold = PatternFill("solid", fgColor="FFF3CD")
    bold_white = Font(bold=True, color="FFFFFF")
    bold = Font(bold=True)
    center = Alignment(horizontal="center", vertical="center")
    thin = Border(*(Side(style="thin"),) * 4)

    wb = openpyxl.Workbook()
    wb.remove(wb.active)

    for slot in slots:
        sid = str(slot["_id"])
        sheet_name = f"{slot['day']} {slot['time_of_day']}"[:31]
        ws = wb.create_sheet(sheet_name)

        title = f"{slot['day']} {slot['time_of_day']} Match — {slot.get('match_time', '')}"
        ws.merge_cells("A1:C1")
        ws["A1"] = title
        ws["A1"].font = Font(bold=True, size=13, color="1E3A5F")

        headers = ["#", "Player Name", "Code"]
        for col, h in enumerate(headers, 1):
            cell = ws.cell(row=3, column=col, value=h)
            cell.fill = navy
            cell.font = bold_white
            cell.alignment = center
            cell.border = thin

        available = sorted(
            (voters[v["captain_id"]] for v in votes
             if v["slot_id"] == sid and v["availability"] == "available" and v["captain_id"] in voters),
            key=lambda u: u["name"].lower(),
        )

        row = 4
        for i, user in enumerate(available, 1):
            ws.cell(row=row, column=1, value=i).alignment = center
            ws.cell(row=row, column=2, value=user["name"])
            ws.cell(row=row, column=3, value=user["team_code"]).alignment = center
            for col in range(1, 4):
                ws.cell(row=row, column=col).border = thin
            row += 1

        summary_row = max(row, 5)
        ws.cell(row=summary_row + 1, column=1, value="Available:").font = bold
        ws.cell(row=summary_row + 1, column=2, value=len(available)).fill = gold

        ws.column_dimensions["A"].width = 6
        ws.column_dimensions["B"].width = 26
        ws.column_dimensions["C"].width = 12

        if not available:
            ws.cell(row=4, column=1, value="No one has voted available for this match yet.")
            ws.merge_cells("A4:C4")

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    filename = f"BCC-Available-Players-{utcnow().strftime('%Y%m%d')}.xlsx"
    return send_file(buf, mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                     as_attachment=True, download_name=filename)


# ── Admins: who can manage the app ──────────────────────────────────────────────
# Any full admin can make another person an admin or take it away, so the app
# never depends on one person (or a database edit) to change the admin team.
# role=="admin" accounts (the shared organiser login) are permanent and can't
# be removed here; is_admin is the flag that turns a captain/player into an
# admin. The last remaining admin can't be removed.

def _admins():
    return list(mongo.db.users.find(
        {"is_active": {"$ne": False}, "$or": [{"role": "admin"}, {"is_admin": True}]},
        {"name": 1, "team_code": 1, "role": 1, "is_admin": 1, "can_run_auctions": 1},
    ).sort("name", 1))


@admin_bp.route("/admins", methods=["GET"])
@admin_only_required
def list_admins():
    return jsonify([{
        "id": str(a["_id"]), "name": a["name"], "team_code": a.get("team_code"),
        "permanent": a.get("role") == "admin",
        "can_run_auctions": can_run_auctions(a),
    } for a in _admins()])


@admin_bp.route("/admins/<user_id>/auctions", methods=["PUT"])
@admin_only_required
def set_auction_permission(user_id):
    """Body: {"can_run_auctions": true|false}. Only admins with it can create,
    run or watch a live auction. The main organiser login always keeps it."""
    data = request.get_json(silent=True) or {}
    allow = data.get("can_run_auctions")
    if not isinstance(allow, bool):
        return jsonify({"error": "can_run_auctions must be true or false"}), 400
    if not ObjectId.is_valid(user_id):
        return jsonify({"error": "Person not found"}), 404
    person = mongo.db.users.find_one({"_id": ObjectId(user_id), "is_active": {"$ne": False}})
    if not person or not (person.get("role") == "admin" or person.get("is_admin")):
        return jsonify({"error": "Admin not found"}), 404
    if person.get("role") == "admin":
        return jsonify({"error": "The main organiser login can always run auctions"}), 400
    was = can_run_auctions(person)
    if allow:
        mongo.db.users.update_one({"_id": person["_id"]}, {"$unset": {"can_run_auctions": ""}})
    else:
        mongo.db.users.update_one({"_id": person["_id"]}, {"$set": {"can_run_auctions": False}})
    log_action(get_jwt_identity(), "auction_rights", "user", user_id,
               old_value={"can_run_auctions": was}, new_value={"can_run_auctions": allow})
    return jsonify({"message": f"{person['name']} {'can now run auctions' if allow else 'can no longer run auctions'}"})


@admin_bp.route("/admins/<user_id>", methods=["PUT"])
@admin_only_required
def set_admin(user_id):
    """Body: {"is_admin": true|false}"""
    data = request.get_json(silent=True) or {}
    if not isinstance(data.get("is_admin"), bool):
        return jsonify({"error": "is_admin must be true or false"}), 400
    make_admin = data["is_admin"]
    if not ObjectId.is_valid(user_id):
        return jsonify({"error": "Person not found"}), 404
    person = mongo.db.users.find_one({"_id": ObjectId(user_id), "is_active": {"$ne": False}})
    if not person:
        return jsonify({"error": "Person not found"}), 404
    if person.get("role") == "admin":
        return jsonify({"error": "This is the main organiser login — it is always an admin"}), 400
    if not make_admin and len(_admins()) <= 1:
        return jsonify({"error": "There must be at least one admin"}), 400
    was = bool(person.get("is_admin"))
    if make_admin:
        mongo.db.users.update_one({"_id": person["_id"]}, {"$set": {"is_admin": True}})
    else:
        mongo.db.users.update_one({"_id": person["_id"]}, {"$unset": {"is_admin": "", "linked_captain_id": ""}})
    log_action(get_jwt_identity(), "admin_rights", "user", user_id,
               old_value={"is_admin": was}, new_value={"is_admin": make_admin})
    return jsonify({"message": f"{person['name']} is {'now an admin' if make_admin else 'no longer an admin'}"})
