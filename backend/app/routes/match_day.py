"""Everything an admin needs to take one match from "who's playing" to an even
auction pool, and to mark who turned up — in bulk, from one screen each.

  /admin/match/<slot_id>/playing     who's in (bulk tick list)
  /admin/match/<slot_id>/pool        groups for this match: view / save / suggest
  /admin/attendance/match-list, /admin/attendance/match   who turned up
"""
from datetime import timedelta

from bson import ObjectId
from flask import Blueprint, jsonify, request
from pymongo import UpdateOne, DeleteOne
from pymongo.errors import DuplicateKeyError

from .. import mongo
from ..services.auction_plan import GROUPS, effective_category, plan_for, suggest_balance
from ..services.settings import get_auction_rules
from ..utils.audit import log_action
from ..utils.auth import admin_required, get_current_user
from ..utils.time_utils import effective_match_date_str, is_voting_window_open, utc_to_ist, utcnow
from .admin import VOTER_FILTER, _get_active_window
from .auction import _order_voters_by_release_rank, captains_for
from .overview import GROUP_LABELS, _match_label

match_day_bp = Blueprint("match_day", __name__)

ANSWERS = ("available", "not_available", "maybe")
HISTORY_DAYS = 60


class _Refused(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


@match_day_bp.errorhandler(_Refused)
def _refused(e):
    return jsonify({"error": str(e)}), e.status


def _slot_or_404(slot_id):
    slot = mongo.db.match_slots.find_one({"_id": ObjectId(slot_id)}) if ObjectId.is_valid(slot_id or "") else None
    if not slot:
        raise _Refused("Match not found", 404)
    return slot


def _match(slot_id):
    slot = _slot_or_404(slot_id)
    window = _get_active_window(slot_id)
    if not window:
        raise _Refused("No voting window has been set for this match yet")
    if window.get("is_cancelled"):
        raise _Refused("This match was cancelled")
    return slot, window


def _is_full_admin(user):
    return user.get("role") == "admin" or user.get("is_admin") is True


def _auction_for(window):
    return mongo.db.auctions.find_one({"window_id": str(window["_id"])}, sort=[("created_at", -1)])


def _refuse_if_auction(window):
    auction = _auction_for(window)
    if auction:
        raise _Refused("The auction for this match has already been created, so its players can't be changed", 409)


def _voters():
    return {str(u["_id"]): u for u in mongo.db.users.find({"is_active": True, **VOTER_FILTER}).sort("name", 1)}


def _answers(slot_id, window):
    return {v["captain_id"]: v["availability"]
            for v in mongo.db.votes.find({"slot_id": slot_id, "window_id": str(window["_id"])})}


def _body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise _Refused("Nothing was sent")
    return data


def _group_map(raw, label):
    if raw in (None, {}):
        return {}
    if not isinstance(raw, dict):
        raise _Refused(f"{label} must be a list of players and groups")
    if any(g not in GROUPS for g in raw.values()):
        raise _Refused("That isn't one of the five groups")
    return raw


def _set_usual(usual, users, admin):
    """Change players' usual (permanent) group. Caller has validated both."""
    changed = {u: g for u, g in usual.items() if users[u].get("auction_category") != g}
    if changed:
        mongo.db.users.bulk_write([UpdateOne({"_id": ObjectId(u)}, {"$set": {"auction_category": g}}) for u, g in changed.items()])
        log_action(admin["_id"], "usual_group_bulk", "user", None,
                   old_value={u: users[u].get("auction_category") for u in changed}, new_value=changed)


def _id_list(raw, label):
    if not isinstance(raw, list) or not all(isinstance(x, str) and ObjectId.is_valid(x) for x in raw):
        raise _Refused(f"{label} must be a list of people")
    return list(dict.fromkeys(raw))


def _captain_pair(raw):
    ids = _id_list(raw, "captains")
    if len(ids) != 2:
        raise _Refused("Pick two different captains")
    found = mongo.db.users.count_documents(
        {"_id": {"$in": [ObjectId(i) for i in ids]}, "role": "captain", "is_active": True})
    if found != 2:
        raise _Refused("Both must be active captains")
    return ids


# ── Who's playing ────────────────────────────────────────────────────────────

@match_day_bp.route("/admin/match/<slot_id>/playing", methods=["GET"])
@admin_required
def get_playing(slot_id):
    slot, window = _match(slot_id)
    answers, plan = _answers(slot_id, window), plan_for(window)
    captains = captains_for(slot, window)
    captain_ids = {c["id"] for c in captains}
    rules = get_auction_rules()
    return jsonify({
        "label": _match_label(slot),
        "teams": [slot.get("team_a_name") or "", slot.get("team_b_name") or ""],
        "rules": {k: rules[k] for k in ("min_pool_size", "max_per_side")},
        "voting_open": is_voting_window_open(window["opens_at"], window["closes_at"]),
        "closed": window["closes_at"] <= utcnow(),
        "can_close": _is_full_admin(get_current_user()),
        "attendance_saved": bool(window.get("attendance_saved_at")),
        "locked": _auction_for(window) is not None,
        "captains": captains,
        "people": [{
            "id": uid, "name": u["name"], "team_code": u["team_code"], "category": effective_category(u, plan),
            "home": u.get("auction_category") if u.get("auction_category") in GROUPS else None,
            "answer": answers.get(uid), "is_captain": uid in captain_ids, "sits_out": uid in plan["sit_out"],
        } for uid, u in _voters().items()],
    })


@match_day_bp.route("/admin/match/<slot_id>/playing", methods=["PUT"])
@admin_required
def save_playing(slot_id):
    """The whole line-up in one save. Body (send only what changed):
      changes    [{"user_id", "availability": "available" | "not_available" | null}]
      groups     {user_id: group} for this match only
      usual      {user_id: group} for good
      sit_out    {user_id: true | false}
      captains   [a, b]
      close      true — no more answers; refused unless the result is ready to auction
      mark_present  true (with close) — attendance for everyone in the auction
    Everything is checked before the first write. Only what the admin changed
    is sent, so a player voting at the same moment isn't overwritten."""
    slot, window = _match(slot_id)
    _refuse_if_auction(window)
    data = _body()
    changes = data.get("changes") or []
    groups, usual = _group_map(data.get("groups"), "groups"), _group_map(data.get("usual"), "usual")
    sits, close, captain_ids = data.get("sit_out") or {}, data.get("close") is True, None
    if not isinstance(sits, dict) or not all(isinstance(v, bool) for v in sits.values()):
        raise _Refused("sit_out must be a list of players")
    if data.get("captains"):
        captain_ids = _captain_pair(data["captains"])
    if not isinstance(changes, list) or not (changes or groups or usual or sits or captain_ids or close):
        raise _Refused("Nothing to save")
    admin, now, wid = get_current_user(), utcnow(), str(window["_id"])
    if close and window["closes_at"] > now and not _is_full_admin(admin):
        raise _Refused("Only full admins can close the list — your changes are not saved yet, so tap Save instead", 403)
    voters, answers = _voters(), _answers(slot_id, window)
    before = plan_for(window)
    plan = {**before, "captains": captain_ids or before["captains"]}
    captains = captains_for(slot, {**window, "auction_plan": plan})
    captain_set = {c["id"] for c in captains}

    wanted = {}
    for c in changes:
        uid, answer = (c.get("user_id"), c.get("availability")) if isinstance(c, dict) else (None, "?")
        if uid not in voters:
            raise _Refused("One of these people isn't on the player list any more — reload and try again")
        if answer is not None and answer not in ANSWERS:
            raise _Refused(f"{voters[uid]['name']}: answer not understood")
        if answer == "available" and uid in captain_set:
            raise _Refused(f"{voters[uid]['name']} is a captain in this match, so isn't marked as a player")
        wanted[uid] = answer
    after = {**answers, **wanted}
    for uid in {**groups, **usual, **sits}:
        if uid not in voters or after.get(uid) != "available" or uid in captain_set:
            raise _Refused("Only players who are playing can be given a group — reload and try again", 409)

    # A move back to their usual group is simply no move.
    home = {u: usual.get(u, voters[u].get("auction_category")) for u in {**groups, **usual}}
    moved = {u: groups[u] for u in groups if u not in usual and groups[u] != home[u]}
    left = {u for u in wanted if after[u] != "available"}  # leaving the match ends their sit-out
    sit_on = [u for u, v in sits.items() if v]
    sit_off = [u for u, v in sits.items() if not v] + [u for u in before["sit_out"] if u in left]
    if close:
        plan["moves"] = {**{u: g for u, g in before["moves"].items() if u not in home}, **moved}
        plan["sit_out"] = [u for u in [*before["sit_out"], *sit_on] if u not in sit_off]
        users = {u: {**voters[u], "auction_category": usual.get(u, voters[u].get("auction_category"))}
                 for u, a in after.items() if a == "available" and u in voters and u not in captain_set}
        plan["sit_out"] = [u for u in plan["sit_out"] if u in users]
        board = _board(slot, window, captains, users, plan)
        if len(captains) != 2:
            raise _Refused("Pick both captains first", 409)
        if not board["ready"]:
            names = ", ".join(GROUP_LABELS[g] for g in board["odd_groups"])
            raise _Refused((f"{names} {'are' if len(board['odd_groups']) > 1 else 'is'} odd" if names
                            else "Some players have no group yet" if board["missing"] else board["warnings"][0])
                           + " — the list may have just changed. Nothing was closed", 409)

    ops, overrides = [], []
    for uid, answer in wanted.items():
        old = answers.get(uid)
        if old == answer:
            continue
        key = {"captain_id": uid, "slot_id": slot_id, "window_id": wid}
        ops.append(DeleteOne(key) if answer is None else UpdateOne(
            key, {"$set": {"availability": answer, "updated_at": now}, "$setOnInsert": {**key, "voted_at": now}}, upsert=True))
        overrides.append({
            "admin_id": str(admin["_id"]), "admin_name": admin["name"], "target_user_id": uid,
            "target_user_name": voters[uid]["name"], "slot_id": slot_id, "action": "clear" if answer is None else "set",
            "old_availability": old, "new_availability": answer, "overridden_at": now,
        })
    if ops:
        mongo.db.votes.bulk_write(ops, ordered=False)
        mongo.db.vote_overrides.insert_many(overrides)
        log_action(admin["_id"], "vote_override_bulk", "vote", slot_id,
                   old_value={o["target_user_id"]: o["old_availability"] for o in overrides},
                   new_value={o["target_user_id"]: o["new_availability"] for o in overrides})
    _set_usual(usual, voters, admin)
    # One field per player, so another admin's changes aren't overwritten.
    update = {"$set": {f"auction_plan.moves.{u}": g for u, g in moved.items()},
              "$unset": {f"auction_plan.moves.{u}": "" for u in set(home) - set(moved)}}
    if captain_ids:
        update["$set"]["auction_plan.captains"] = captain_ids
    if sit_on:
        update["$addToSet"] = {"auction_plan.sit_out": {"$each": sit_on}}
    if close and window["closes_at"] > now:
        update["$set"].update({"closes_at": now, "closed_early": True})
        if window["opens_at"] > now:  # closed before it ever opened: no "voting is open" message
            update["$set"].update({"opens_at": now, "notified_at": window.get("notified_at") or now})
    update = {k: v for k, v in update.items() if v}
    if sit_off:
        mongo.db.voting_windows.update_one({"_id": window["_id"]}, {"$pullAll": {"auction_plan.sit_out": sit_off}})
    if update:
        mongo.db.voting_windows.update_one({"_id": window["_id"]}, update)
    if update or sit_off:
        log_action(admin["_id"], "auction_plan", "voting_window", wid,
                   old_value={"moves": {u: before["moves"].get(u) for u in home}, "sit_out": before["sit_out"], "captains": before["captains"]},
                   new_value={"moves": moved, "sit_out": sit_on, "back_in": sit_off, "captains": captain_ids, "closed": close})
    present = []
    if close and data.get("mark_present") is True:
        present = [u for u in users if u not in plan["sit_out"]]
        for uid in present:
            _record({"slot_id": slot_id, "window_id": wid, "user_id": uid}, True, admin, now)
        mongo.db.voting_windows.update_one({"_id": window["_id"]}, {"$set": {"attendance_saved_at": now}})
        log_action(admin["_id"], "attendance_save", "voting_window", wid, new_value={"present": present})
    total = len(ops) + len(home) + len(sits) + (1 if captain_ids and captain_ids != before["captains"] else 0)
    message = f"Saved {total} change{'' if total == 1 else 's'}"
    if close:
        message = f"List closed — {board['total']} players" + (f", {len(present)} marked present" if present else "")
    return jsonify({"message": message, "changed": len(ops)})


# ── Groups for this match (odd / even) ───────────────────────────────────────

def _pool(slot_id, slot, window, plan):
    """(captains, {uid: user} of everyone in the pool, plan limited to them)."""
    captains = captains_for(slot, window)
    captain_ids = {c["id"] for c in captains}
    voters = _voters()
    users = {uid: voters[uid] for uid, a in _answers(slot_id, window).items()
             if a == "available" and uid in voters and uid not in captain_ids}
    plan = {"moves": {u: c for u, c in plan["moves"].items() if u in users},
            "sit_out": [u for u in plan["sit_out"] if u in users], "captains": plan["captains"]}
    return captains, users, plan


def _split(users, plan):
    by_group, missing = {g: [] for g in GROUPS}, []
    for uid, u in users.items():
        if uid in plan["sit_out"]:
            continue
        cat = effective_category(u, plan)
        (by_group[cat] if cat else missing).append(uid)
    return by_group, missing


def _board(slot, window, captains, users, plan):
    by_group, missing = _split(users, plan)
    rules = get_auction_rules()
    total = sum(len(ids) for ids in by_group.values())
    odd = [g for g in GROUPS if len(by_group[g]) % 2]
    warnings = []
    if total + len(missing) < rules["min_pool_size"]:
        warnings.append(f"Only {total + len(missing)} players — an auction needs at least {rules['min_pool_size']}")
    if total > 2 * rules["max_per_side"]:
        warnings.append(f"{total} players is more than {rules['max_per_side']} a side")
    return {
        "label": _match_label(slot),
        "locked": _auction_for(window) is not None,
        "captains": captains,
        "players": [{
            "id": uid, "name": u["name"], "team_code": u["team_code"],
            "home": u.get("auction_category") if u.get("auction_category") in GROUPS else None,
            "group": effective_category(u, plan), "sitting_out": uid in plan["sit_out"],
        } for uid, u in users.items()],
        "counts": {g: len(by_group[g]) for g in GROUPS},
        "odd_groups": odd,
        "missing": missing,
        "total": total,
        "warnings": warnings,
        "ready": not odd and not missing and not warnings,
        "plan": plan,
    }


@match_day_bp.route("/admin/match/<slot_id>/pool", methods=["GET"])
@admin_required
def get_pool(slot_id):
    slot, window = _match(slot_id)
    captains, users, plan = _pool(slot_id, slot, window, plan_for(window))
    return jsonify(_board(slot, window, captains, users, plan))


@match_day_bp.route("/admin/match/<slot_id>/pool", methods=["PUT"])
@admin_required
def save_pool(slot_id):
    """Body: {"moves": {user_id: group}, "sit_out": [user_id], "usual"?:
    {user_id: group}} — moves and sit_out are this match only ({} puts everyone
    back in their usual group); usual changes it for good."""
    slot, window = _match(slot_id)
    _refuse_if_auction(window)
    data = _body()
    moves, sit_out = _group_map(data.get("moves"), "moves"), _id_list(data.get("sit_out") or [], "sit_out")
    usual = _group_map(data.get("usual"), "usual")
    captains, users, _ = _pool(slot_id, slot, window, plan_for(window))
    if any(uid not in users for uid in [*moves, *usual, *sit_out]):
        raise _Refused("Someone here is no longer playing — reload and try again", 409)
    _set_usual(usual, users, get_current_user())
    for u, g in usual.items():
        users[u]["auction_category"] = g
    plan = {"moves": {u: g for u, g in moves.items() if u not in usual and users[u].get("auction_category") != g}, "sit_out": sit_out}
    before = plan_for(window)
    plan["captains"] = before["captains"]
    mongo.db.voting_windows.update_one({"_id": window["_id"]}, {"$set": {"auction_plan": plan}})
    log_action(get_current_user()["_id"], "auction_plan", "voting_window", str(window["_id"]),
               old_value=before, new_value=plan)
    return jsonify(_board(slot, window, captains, users, plan))


@match_day_bp.route("/admin/match/<slot_id>/pool/suggest", methods=["GET", "POST"])
@admin_required
def suggest_pool(slot_id):
    """The fewest changes that make every group even. Nothing is saved — the
    admin sees it first. GET works from what's saved; POST from a line-up still
    being edited: {"players": {user_id: group | null}} (who's in the groups)."""
    slot, window = _match(slot_id)
    if request.method == "POST":
        chosen, voters = _body().get("players"), _voters()
        if not isinstance(chosen, dict) or any(u not in voters or g not in (*GROUPS, None) for u, g in chosen.items()):
            raise _Refused("The player list changed — reload and try again", 409)
        captains, users = [], {u: voters[u] for u in chosen}
        plan = {"moves": {u: g for u, g in chosen.items() if g}, "sit_out": [], "captains": []}
    else:
        captains, users, plan = _pool(slot_id, slot, window, plan_for(window))
    by_group, missing = _split(users, plan)
    extra = suggest_balance(by_group, missing, lambda g, ids: _order_voters_by_release_rank(ids, g, users))
    new = {"moves": {**plan["moves"], **extra["moves"]}, "sit_out": plan["sit_out"] + extra["sit_out"],
           "captains": plan["captains"]}
    return jsonify({
        "changes": [{"id": u, "name": users[u]["name"], "from": effective_category(users[u], plan), "to": g}
                    for u, g in extra["moves"].items()]
                   + [{"id": u, "name": users[u]["name"], "from": effective_category(users[u], plan), "to": "sit_out"}
                      for u in extra["sit_out"]],
        "plan": new,
        "result": _board(slot, window, captains, users, new),
    })


@match_day_bp.route("/admin/match/<slot_id>/captains", methods=["PUT"])
@admin_required
def save_captains(slot_id):
    """Body: {"captain_ids": [a, b]} — this match's two captains. They run the
    draft, so they're never counted in a group."""
    slot, window = _match(slot_id)
    _refuse_if_auction(window)
    ids = _captain_pair(_body().get("captain_ids"))
    before = plan_for(window)
    mongo.db.voting_windows.update_one({"_id": window["_id"]}, {"$set": {"auction_plan": {**before, "captains": ids}}})
    log_action(get_current_user()["_id"], "match_captains", "voting_window", str(window["_id"]),
               old_value=before["captains"], new_value=ids)
    slot, window = _match(slot_id)
    captains, users, plan = _pool(slot_id, slot, window, plan_for(window))
    return jsonify(_board(slot, window, captains, users, plan))


# ── Who turned up ────────────────────────────────────────────────────────────

def _window_by_id(window_id):
    window = mongo.db.voting_windows.find_one({"_id": ObjectId(window_id)}) if ObjectId.is_valid(window_id or "") else None
    if not window:
        raise _Refused("Match not found", 404)
    return _slot_or_404(window["slot_id"]), window


def _match_date(slot, window):
    if slot.get("match_date"):
        return slot["match_date"]
    if window.get("is_active"):
        return effective_match_date_str(slot)
    return utc_to_ist(window["closes_at"]).date().isoformat()


@match_day_bp.route("/admin/attendance/match-list", methods=["GET"])
@admin_required
def attendance_matches():
    since = utcnow() - timedelta(days=HISTORY_DAYS)
    slots = {str(s["_id"]): s for s in mongo.db.match_slots.find({"is_test": {"$ne": True}})}
    rows, seen = [], set()
    for w in mongo.db.voting_windows.find(
            {"closes_at": {"$gte": since}, "opens_at": {"$lte": utcnow()}, "is_cancelled": {"$ne": True}}).sort("created_at", -1):
        slot = slots.get(w["slot_id"])
        # A dated match has one window that counts (the newest); the fixed
        # weekend slots repeat, so each of their windows is its own match.
        if not slot or (slot.get("match_date") and w["slot_id"] in seen):
            continue
        seen.add(w["slot_id"])
        rows.append({"window_id": str(w["_id"]), "slot_id": w["slot_id"], "label": _match_label(slot),
                     "date": _match_date(slot, w), "saved": bool(w.get("attendance_saved_at"))})
    rows.sort(key=lambda r: r["date"] or "", reverse=True)
    return jsonify({"matches": rows})


def _attendance_view(slot, window):
    sid, wid = window["slot_id"], str(window["_id"])
    voters = _voters()
    # One record per person per match; a record without `present` is from before
    # absences were counted, when only people who came were recorded.
    record = {c["user_id"]: c.get("present", True) for c in mongo.db.attendance_credits.find({"slot_id": sid, "window_id": wid})}
    auction = mongo.db.auctions.find_one({"window_id": wid, "is_test": {"$ne": True}}, sort=[("created_at", -1)])
    team_of, captain_ids, teams = {}, set(), []
    if auction:
        captain_ids = {auction["captain_a_id"], auction["captain_b_id"]}
        for key, cid in (("a", auction["captain_a_id"]), ("b", auction["captain_b_id"])):
            cap = mongo.db.users.find_one({"_id": ObjectId(cid)}) or {}
            teams.append({"key": key, "name": cap.get("team_name") or f"{cap.get('name', 'Captain')}'s team"})
            team_of[cid] = key
        side_of = {auction["captain_a_id"]: "a", auction["captain_b_id"]: "b"}
        for p in mongo.db.auction_players.find({"auction_id": str(auction["_id"])}):
            team_of[p["user_id"]] = side_of.get(p.get("sold_to"))
        roster = set(team_of)
    else:
        captain_ids = {c["id"] for c in captains_for(slot, window)}
        roster = {u for u, a in _answers(sid, window).items() if a == "available"}
    # Match captains aren't part of attendance, so "Select all" must not tick
    # them; an admin can still add one by name.
    listed = roster - captain_ids
    roster = listed | set(record)
    return {
        "window_id": wid, "label": _match_label(slot), "date": _match_date(slot, window),
        "saved": bool(window.get("attendance_saved_at")), "teams": teams,
        "people": [{"id": uid, "name": u["name"], "team_code": u["team_code"], "team": team_of.get(uid),
                    "is_captain": uid in captain_ids, "present": record.get(uid, False), "added": uid not in listed}
                   for uid, u in voters.items() if uid in roster],
        "others": [{"id": uid, "name": u["name"], "team_code": u["team_code"]}
                   for uid, u in voters.items() if uid not in roster],
    }


@match_day_bp.route("/admin/attendance/match", methods=["GET"])
@admin_required
def get_match_attendance():
    slot, window = _window_by_id(request.args.get("window_id"))
    return jsonify(_attendance_view(slot, window))


def _bump(user_id, present, total):
    """Change someone's present/total counts in one atomic step, % recomputed."""
    def plus(field, by):
        return {"$max": [0, {"$add": [{"$ifNull": [f"${field}", 0]}, by]}]}
    mongo.db.users.update_one({"_id": ObjectId(user_id)}, [
        {"$set": {"matches_present": plus("matches_present", present), "total_matches": plus("total_matches", total)}},
        {"$set": {"attendance_percentage": {"$cond": [
            {"$gt": ["$total_matches", 0]},
            {"$round": [{"$multiply": [{"$divide": ["$matches_present", "$total_matches"]}, 100]}, 2]}, None]}}},
    ])


def _record(key, present, admin, now):
    """Set one person's record for one match, moving their totals by exactly
    the difference. present: True / False / None (no record). Returns True if
    anything changed. find_one_and_* returns the previous record, so the same
    save arriving twice, or from two admins, is never counted twice."""
    if present is None:
        old = mongo.db.attendance_credits.find_one_and_delete(key)
    else:
        change = {"$set": {"present": present, "credited_by": str(admin["_id"]), "credited_at": now}, "$setOnInsert": key}
        try:
            old = mongo.db.attendance_credits.find_one_and_update(key, change, upsert=True)
        except DuplicateKeyError:
            old = mongo.db.attendance_credits.find_one_and_update(key, change)
    was = None if old is None else old.get("present", True)
    if was == present:
        return False
    _bump(key["user_id"], (present is True) - (was is True), (present is not None) - (was is not None))
    return True


@match_day_bp.route("/admin/attendance/match", methods=["PUT"])
@admin_required
def save_match_attendance():
    """Body: {"window_id", "present": [ids], "absent": [ids], "removed": [ids]}.
    Present counts +1 present and +1 match; absent counts +1 match only, so it
    lowers their %; removed takes them off this match altogether. Saving again
    corrects the numbers; people not listed are left alone."""
    data = _body()
    slot, window = _window_by_id(data.get("window_id"))
    if window.get("is_cancelled"):
        raise _Refused("This match was cancelled")
    lists = {k: _id_list(data.get(k) if k == "present" else data.get(k) or [], k) for k in ("present", "absent", "removed")}
    everyone = [u for ids in lists.values() for u in ids]
    if len(everyone) != len(set(everyone)):
        raise _Refused("Someone is marked two different ways")
    voters = _voters()
    if any(uid not in voters for uid in lists["present"] + lists["absent"]):
        raise _Refused("One of these people isn't on the player list any more — reload and try again")
    admin, now = get_current_user(), utcnow()
    sid, wid = window["slot_id"], str(window["_id"])
    changed = {k: [uid for uid in lists[k] if _record({"slot_id": sid, "window_id": wid, "user_id": uid}, value, admin, now)]
               for k, value in (("present", True), ("absent", False), ("removed", None))}
    mongo.db.voting_windows.update_one({"_id": window["_id"]}, {"$set": {"attendance_saved_at": now}})
    if any(changed.values()):
        log_action(admin["_id"], "attendance_save", "voting_window", wid, new_value=changed)
    window["attendance_saved_at"] = now
    return jsonify({"message": f"Attendance saved — {len(lists['present'])} present, {len(lists['absent'])} absent",
                    "changed": sum(len(v) for v in changed.values()), "attendance": _attendance_view(slot, window)})
