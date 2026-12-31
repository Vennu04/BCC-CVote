"""Auctions done offline: record the match and its two teams, mark attendance.

  POST   /admin/match/<slot_id>/offline           mark "Auction done offline"
  DELETE /admin/match/<slot_id>/offline           undo: unmark, reverse teams + attendance
  GET    /admin/match/<slot_id>/offline           state for the screen (and the saved teams as text)
  POST   /admin/match/<slot_id>/offline/preview   {"text"} → parsed teams, each player matched / possible / new
  PUT    /admin/match/<slot_id>/offline/teams     save the confirmed teams (one transaction)
  GET    /matches/<slot_id>/teams                 final teams for everyone, once they are final

Data: the mark lives on the match's voting window (auction_mode "offline",
with reason, who and when); the teams live in match_teams, one document per
match (unique window_id), so saving again updates it. That document also
remembers each listed player's attendance from before the first save and the
team jerseys it replaced, which is what undo and corrections put back.
"""
from bson import ObjectId
from flask import Blueprint, jsonify, request
from flask_jwt_extended import jwt_required

from .. import mongo
from ..services.players import create_player
from ..services.team_paste import duplicate_errors, match_name, pair_teams, parse_teams
from ..services.txn import run_atomic
from ..utils.audit import log_action
from ..utils.auth import admin_required, get_current_user
from ..utils.time_utils import utcnow
from .admin import VOTER_FILTER, _get_active_window

offline_bp = Blueprint("offline", __name__)

OFFLINE_REASON = "Auction done in offline"
SOURCE = "offline_teams"
MAX_PLAYERS = 30


class _Refused(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


@offline_bp.errorhandler(_Refused)
def _refused(e):
    return jsonify({"error": str(e)}), e.status


# ---- lookups ----

def _match(slot_id):
    slot = mongo.db.match_slots.find_one({"_id": ObjectId(slot_id)}) if ObjectId.is_valid(slot_id or "") else None
    if not slot:
        raise _Refused("Match not found", 404)
    window = _get_active_window(slot_id)
    if not window:
        raise _Refused("This match has no date set yet — schedule it first")
    if window.get("is_cancelled"):
        raise _Refused("This match was called off")
    return slot, window


def _real_auction(window):
    return mongo.db.auctions.find_one({"window_id": str(window["_id"]), "is_test": {"$ne": True}},
                                      sort=[("created_at", -1)])


def _is_offline(window):
    return window.get("auction_mode") == "offline"


def _fixture_teams(slot_id):
    """The two tournament teams of the fixture this match belongs to ([] if none)."""
    fixture = mongo.db.tournament_fixtures.find_one({"match_slot_id": slot_id})
    if not fixture:
        return []
    by_id = {t["_id"]: t for t in mongo.db.tournament_teams.find({"_id": {"$in": [fixture["team1_id"], fixture["team2_id"]]}})}
    return [by_id[i] for i in (fixture["team1_id"], fixture["team2_id"]) if i in by_id]


def _fixture_info(slot_id):
    """The tournament fixture behind this match, in the shape the Close match
    dialog reads — so the import screen can close the match right after the
    teams are saved. None for a match outside a tournament."""
    fixture = mongo.db.tournament_fixtures.find_one({"match_slot_id": slot_id})
    if not fixture:
        return None
    names = {t["_id"]: t["name"] for t in mongo.db.tournament_teams.find({"_id": {"$in": [fixture["team1_id"], fixture["team2_id"]]}})}
    return {"id": str(fixture["_id"]), "team1_name": names.get(fixture["team1_id"], "Team 1"), "team2_name": names.get(fixture["team2_id"], "Team 2"),
            "date": fixture.get("date"), "time": fixture.get("time"), "result": fixture.get("result"),
            "result_outcome": fixture.get("result_outcome"), "result_note": fixture.get("result_note")}


def _people():
    return [{"id": str(u["_id"]), "name": u["name"], "team_code": u.get("team_code"),
             "category": u.get("auction_category"), "role": u.get("role")}
            for u in mongo.db.users.find({"is_active": True, **VOTER_FILTER},
                                         {"name": 1, "team_code": 1, "auction_category": 1, "role": 1}).sort("name", 1)]


def _team_doc(window):
    return mongo.db.match_teams.find_one({"window_id": str(window["_id"])})


def _names(ids):
    oids = [ObjectId(i) for i in ids if ObjectId.is_valid(i)]
    return {str(u["_id"]): u for u in mongo.db.users.find({"_id": {"$in": oids}}, {"name": 1, "team_code": 1, "auction_category": 1})}


def _teams_out(doc):
    if not doc:
        return None
    people = _names([p for t in doc["teams"] for p in t["player_ids"]])
    return [{
        "side": t["side"], "name": t["name"], "jersey": t.get("jersey") or "",
        "tournament_team_id": t.get("tournament_team_id"),
        "captain_id": t.get("captain_id"),
        "players": [{"id": p, "name": (people.get(p) or {}).get("name", "?"), "team_code": (people.get(p) or {}).get("team_code"),
                     "captain": p == t.get("captain_id")} for p in t["player_ids"]],
    } for t in doc["teams"]]


def teams_as_text(teams):
    """Saved teams in the same format the import reads — used to prefill the
    box when an admin corrects the teams, and readable on WhatsApp as is."""
    blocks = []
    for t, label in zip(teams, ("Team A", "Team B")):
        lines = [f"{label} : {t['name']}"]
        if t.get("jersey"):
            lines.append(f"Jersey: {t['jersey']}")
        lines += [f"{i}. {p['name']}{' (c)' if p.get('captain') else ''}" for i, p in enumerate(t["players"], 1)]
        blocks.append("\n".join(lines))
    return "\n".join(blocks)


def _state(slot, window):
    doc = _team_doc(window)
    auction = _real_auction(window)
    teams = _teams_out(doc)
    offline = None
    if _is_offline(window):
        offline = {"reason": window.get("offline_reason"), "by": window.get("offline_by_name"),
                   "at": window["offline_at"].isoformat() if window.get("offline_at") else None}
    return {
        "slot_id": str(slot["_id"]), "window_id": str(window["_id"]),
        "label": f"{slot.get('team_a_name') or 'Team A'} vs {slot.get('team_b_name') or 'Team B'}",
        "match_date": slot.get("match_date"),
        "offline": offline,
        "auction": {"id": str(auction["_id"]), "status": auction["status"]} if auction else None,
        "fixture_teams": [{"id": str(t["_id"]), "name": t["name"], "jersey": t.get("jersey") or ""} for t in _fixture_teams(str(slot["_id"]))],
        "fixture": _fixture_info(str(slot["_id"])),
        "teams": teams,
        "text": teams_as_text(teams) if teams else "",
        "saved_at": doc["updated_at"].isoformat() if doc else None,
    }


# ---- attendance writes that can be undone / rolled back ----

def _bump(tx, user_id, present, total):
    if not present and not total:
        return

    def plus(field, by):
        return {"$max": [0, {"$add": [{"$ifNull": [f"${field}", 0]}, by]}]}
    mongo.db.users.update_one({"_id": ObjectId(user_id)}, [
        {"$set": {"matches_present": plus("matches_present", present), "total_matches": plus("total_matches", total)}},
        {"$set": {"attendance_percentage": {"$cond": [
            {"$gt": ["$total_matches", 0]},
            {"$round": [{"$multiply": [{"$divide": ["$matches_present", "$total_matches"]}, 100]}, 2]}, None]}}},
    ], session=tx.session)


def _current_credit(tx, key):
    c = mongo.db.attendance_credits.find_one(key, session=tx.session)
    return None if c is None else c.get("present", True)


def _set_credit(tx, key, present, admin_id, now):
    """One person's record for one match → present (True / False / None = no
    record), moving their totals by the difference — same rules as the
    Attendance page, so the two can never disagree."""
    if present is None:
        old = mongo.db.attendance_credits.find_one_and_delete(key, session=tx.session)
    else:
        old = mongo.db.attendance_credits.find_one_and_update(
            key, {"$set": {"present": present, "credited_by": admin_id, "credited_at": now, "source": SOURCE},
                  "$setOnInsert": key}, upsert=True, session=tx.session)
    was = None if old is None else old.get("present", True)
    d_present, d_total = (present is True) - (was is True), (present is not None) - (was is not None)
    _bump(tx, key["user_id"], d_present, d_total)

    def undo():
        if old is None:
            mongo.db.attendance_credits.delete_one(key)
        else:
            mongo.db.attendance_credits.replace_one(key, old, upsert=True)
        _bump(type("T", (), {"session": None})(), key["user_id"], -d_present, -d_total)
    tx.on_undo(undo)


def _restore_doc(tx, collection, query, old):
    """Register putting one document back as it was (or removing it)."""
    def undo():
        if old is None:
            mongo.db[collection].delete_one(query)
        else:
            mongo.db[collection].replace_one({"_id": old["_id"]}, old, upsert=True)
    tx.on_undo(undo)


# ---- routes ----

@offline_bp.route("/admin/match/<slot_id>/offline", methods=["GET"])
@admin_required
def offline_state(slot_id):
    slot, window = _match(slot_id)
    return jsonify(_state(slot, window))


@offline_bp.route("/admin/match/<slot_id>/offline", methods=["POST"])
@admin_required
def mark_offline(slot_id):
    slot, window = _match(slot_id)
    auction = _real_auction(window)
    if auction:
        what = {"completed": "has already been completed", "active": "is running right now"}.get(auction["status"], "has already been created")
        raise _Refused(f"The live auction for this match {what}, so it can't be marked as done offline", 409)
    if _is_offline(window):
        return jsonify({"message": "Already marked as done offline", **_state(slot, window)})
    admin = get_current_user()
    now = utcnow()
    result = mongo.db.voting_windows.update_one(
        {"_id": window["_id"], "auction_mode": {"$ne": "offline"}},
        {"$set": {"auction_mode": "offline", "offline_reason": OFFLINE_REASON, "offline_by": str(admin["_id"]),
                  "offline_by_name": admin["name"], "offline_at": now}})
    if result.modified_count:
        log_action(admin["_id"], "auction_offline", "voting_window", str(window["_id"]),
                   new_value={"reason": OFFLINE_REASON, "slot_id": slot_id})
    window = mongo.db.voting_windows.find_one({"_id": window["_id"]})
    return jsonify({"message": "Marked as auction done offline — now paste the two teams", **_state(slot, window)})


@offline_bp.route("/admin/match/<slot_id>/offline", methods=["DELETE"])
@admin_required
def undo_offline(slot_id):
    slot, window = _match(slot_id)
    if not _is_offline(window):
        raise _Refused("This match isn't marked as done offline", 409)
    admin = get_current_user()
    admin_id, now, wid = str(admin["_id"]), utcnow(), str(window["_id"])

    def undo(tx):
        doc = mongo.db.match_teams.find_one({"window_id": wid}, session=tx.session)
        reversed_count = 0
        if doc:
            for uid, before in (doc.get("prior_credits") or {}).items():
                _set_credit(tx, {"slot_id": window["slot_id"], "window_id": wid, "user_id": uid}, before, admin_id, now)
                reversed_count += 1
            for team_id, before in (doc.get("prior_jerseys") or {}).items():
                team = mongo.db.tournament_teams.find_one({"_id": ObjectId(team_id)}, session=tx.session)
                if team:
                    change = {"$set": {"jersey": before}} if before else {"$unset": {"jersey": ""}}
                    mongo.db.tournament_teams.update_one({"_id": team["_id"]}, change, session=tx.session)
                    _restore_doc(tx, "tournament_teams", {"_id": team["_id"]}, team)
            mongo.db.match_teams.delete_one({"_id": doc["_id"]}, session=tx.session)
            _restore_doc(tx, "match_teams", {"_id": doc["_id"]}, doc)
        before_window = mongo.db.voting_windows.find_one({"_id": window["_id"]}, session=tx.session)
        unset = {"auction_mode": "", "offline_reason": "", "offline_by": "", "offline_by_name": "", "offline_at": "",
                 "offline_teams_saved_at": ""}
        change = {"$unset": unset}
        if doc:
            prior_saved = doc.get("prior_attendance_saved_at")
            if prior_saved:
                change["$set"] = {"attendance_saved_at": prior_saved}
            else:
                unset["attendance_saved_at"] = ""
        mongo.db.voting_windows.update_one({"_id": window["_id"]}, change, session=tx.session)
        _restore_doc(tx, "voting_windows", {"_id": window["_id"]}, before_window)
        return reversed_count, bool(doc)

    reversed_count, had_teams = run_atomic(undo)
    log_action(admin["_id"], "auction_offline_undo", "voting_window", wid,
               old_value={"reason": window.get("offline_reason"), "had_teams": had_teams, "attendance_reversed": reversed_count})
    window = mongo.db.voting_windows.find_one({"_id": window["_id"]})
    return jsonify({"message": "Undone — the match is back to a normal auction" + (" and its teams and attendance were removed" if had_teams else ""),
                    **_state(slot, window)})


@offline_bp.route("/admin/match/<slot_id>/offline/preview", methods=["POST"])
@admin_required
def preview_teams(slot_id):
    slot, window = _match(slot_id)
    text = (request.get_json(silent=True) or {}).get("text") or ""
    if len(text) > 10000:
        raise _Refused("That's too much text — paste just the two teams")
    parsed = parse_teams(text)
    people = _people()
    fixture = _fixture_teams(str(slot["_id"]))
    paired = pair_teams([t["name"] for t in parsed["teams"]], fixture)
    teams = []
    for t, ft in zip(parsed["teams"], paired + [None] * len(parsed["teams"])):
        players = []
        for p in t["players"]:
            m = match_name(p["name"], people)
            players.append({**p, **m})
        teams.append({**t, "tournament_team_id": str(ft["_id"]) if ft else None,
                      "tournament_team_name": ft["name"] if ft else None, "players": players})
    errors = list(parsed["errors"])
    # Two different pasted names that are the same person (e.g. one team lists
    # "Ravi", the other "ravi ") are caught by name above; same matched account
    # twice is caught here.
    errors += duplicate_errors([[p["user_id"] for p in t["players"] if p["user_id"]] for t in teams],
                               [t["name"] or t["label"] for t in teams], key=lambda x: x)
    counts = {s: sum(1 for t in teams for p in t["players"] if p["status"] == s) for s in ("matched", "possible", "new")}
    return jsonify({"teams": teams, "errors": errors, "warnings": parsed["warnings"], "counts": counts,
                    "fixture_teams": [{"id": str(t["_id"]), "name": t["name"], "jersey": t.get("jersey") or ""} for t in fixture],
                    "already_saved": bool(_team_doc(window)), "offline": _is_offline(window),
                    # everyone, so a name can be linked to any player — not only the suggestions
                    "people": [{"id": p["id"], "name": p["name"], "team_code": p.get("team_code")} for p in people]})


def _validate(body, slot):
    teams = body.get("teams")
    if not isinstance(teams, list) or len(teams) != 2:
        raise _Refused("Send exactly two teams")
    fixture_ids = {str(t["_id"]) for t in _fixture_teams(str(slot["_id"]))}
    people = {p["id"]: p for p in _people()}
    clean, used_team_ids = [], set()
    for side, t in zip(("A", "B"), teams):
        name = " ".join(str(t.get("name") or "").split())
        if not name:
            raise _Refused(f"Team {side} needs a name")
        ttid = t.get("tournament_team_id") or None
        if ttid and (ttid not in fixture_ids or ttid in used_team_ids):
            raise _Refused(f"Team {side} is linked to a team that isn't playing this match")
        if ttid:
            used_team_ids.add(ttid)
        players = t.get("players")
        if not isinstance(players, list) or not players:
            raise _Refused(f"{name} has no players")
        if len(players) > MAX_PLAYERS:
            raise _Refused(f"{name} has more than {MAX_PLAYERS} players")
        rows = []
        for p in players:
            uid, pname = p.get("user_id") or None, " ".join(str(p.get("name") or "").split())
            if uid:
                if uid not in people:
                    raise _Refused(f"{pname or 'A player'} isn't an active player any more — preview again")
                rows.append({"user_id": uid, "name": people[uid]["name"], "create": False, "captain": bool(p.get("captain"))})
            elif p.get("create") is True and pname:
                rows.append({"user_id": None, "name": pname, "create": True, "captain": bool(p.get("captain"))})
            else:
                raise _Refused(f"Choose who “{pname or '?'}” is, or pick Create new")
        if sum(r["captain"] for r in rows) > 1:
            raise _Refused(f"{name} has more than one captain")
        clean.append({"side": side, "name": name, "jersey": " ".join(str(t.get("jersey") or "").split())[:40],
                      "tournament_team_id": ttid, "players": rows})
    names = [t["name"] for t in clean]
    errors = []
    seen = {}
    for ti, t in enumerate(clean):
        for r in t["players"]:
            if not r["user_id"]:
                continue
            if r["user_id"] in seen:
                where = names[ti] if seen[r["user_id"]] == ti else f"both {names[seen[r['user_id']]]} and {names[ti]}"
                errors.append(f"{r['name']} is listed twice ({where})")
            seen.setdefault(r["user_id"], ti)
    errors += duplicate_errors([[r["name"] for r in t["players"] if r["create"]] for t in clean], names)
    if errors:
        raise _Refused(errors[0])
    return clean


@offline_bp.route("/admin/match/<slot_id>/offline/teams", methods=["PUT"])
@admin_required
def save_teams(slot_id):
    slot, window = _match(slot_id)
    if not _is_offline(window):
        raise _Refused("Mark the match as “Auction done offline” first", 409)
    if _real_auction(window):
        raise _Refused("This match has a live auction, so offline teams can't be saved", 409)
    teams = _validate(request.get_json(silent=True) or {}, slot)
    admin = get_current_user()
    admin_id, now, wid, sid = str(admin["_id"]), utcnow(), str(window["_id"]), window["slot_id"]

    def save(tx):
        existing = mongo.db.match_teams.find_one({"window_id": wid}, session=tx.session)
        window_now = mongo.db.voting_windows.find_one({"_id": window["_id"]}, session=tx.session)
        prior = dict((existing or {}).get("prior_credits") or {})
        prior_jerseys = dict((existing or {}).get("prior_jerseys") or {})
        prior_saved_at = existing.get("prior_attendance_saved_at") if existing else window_now.get("attendance_saved_at")
        old_listed = {p for t in (existing or {}).get("teams", []) for p in t["player_ids"]}

        created, taken, out_teams = [], set(), []
        for t in teams:
            ids, captain_id = [], None
            for r in t["players"]:
                uid = r["user_id"]
                if r["create"]:
                    doc, password = create_player(r["name"], created_by=admin_id, session=tx.session, taken=taken,
                                                  extra={"created_via": SOURCE, "created_for_window": wid})
                    taken.add(doc["team_code"])
                    uid = str(doc["_id"])
                    _restore_doc(tx, "users", {"_id": doc["_id"]}, None)
                    created.append({"id": uid, "name": doc["name"], "team_code": doc["team_code"], "password": password,
                                    "team": t["name"]})
                ids.append(uid)
                if r["captain"]:
                    captain_id = uid
            out_teams.append({"side": t["side"], "name": t["name"], "jersey": t["jersey"],
                              "tournament_team_id": t["tournament_team_id"], "captain_id": captain_id, "player_ids": ids})

        listed = {p for t in out_teams for p in t["player_ids"]}
        for uid in listed:
            key = {"slot_id": sid, "window_id": wid, "user_id": uid}
            if uid not in prior:
                prior[uid] = _current_credit(tx, key)
            _set_credit(tx, key, True, admin_id, now)
        for uid in old_listed - listed:  # taken off a team in a correction: back to how they were
            _set_credit(tx, {"slot_id": sid, "window_id": wid, "user_id": uid}, prior.pop(uid, None), admin_id, now)

        for t in out_teams:
            if not (t["tournament_team_id"] and t["jersey"]):
                continue
            team = mongo.db.tournament_teams.find_one({"_id": ObjectId(t["tournament_team_id"])}, session=tx.session)
            if not team or team.get("jersey") == t["jersey"]:
                continue
            prior_jerseys.setdefault(t["tournament_team_id"], team.get("jersey"))
            mongo.db.tournament_teams.update_one({"_id": team["_id"]}, {"$set": {"jersey": t["jersey"]}}, session=tx.session)
            _restore_doc(tx, "tournament_teams", {"_id": team["_id"]}, team)

        doc = {"slot_id": sid, "window_id": wid, "source": SOURCE, "teams": out_teams,
               "prior_credits": prior, "prior_jerseys": prior_jerseys, "prior_attendance_saved_at": prior_saved_at,
               "updated_by": admin_id, "updated_at": now,
               "created_by": (existing or {}).get("created_by", admin_id), "created_at": (existing or {}).get("created_at", now)}
        if existing:
            doc["_id"] = existing["_id"]
            mongo.db.match_teams.replace_one({"_id": existing["_id"]}, doc, session=tx.session)
        else:
            doc["_id"] = mongo.db.match_teams.insert_one(doc, session=tx.session).inserted_id
        _restore_doc(tx, "match_teams", {"_id": doc["_id"]}, existing)

        mongo.db.voting_windows.update_one({"_id": window["_id"]},
                                           {"$set": {"attendance_saved_at": now, "offline_teams_saved_at": now}}, session=tx.session)
        _restore_doc(tx, "voting_windows", {"_id": window["_id"]}, window_now)
        return created, len(listed), bool(existing)

    created, attended, updated = run_atomic(save)
    log_action(admin["_id"], "offline_teams_update" if updated else "offline_teams_create", "voting_window", wid,
               new_value={"teams": [{"name": t["name"], "players": len(t["players"])} for t in teams],
                          "attended": attended, "created_players": [c["team_code"] for c in created]})
    window = mongo.db.voting_windows.find_one({"_id": window["_id"]})
    return jsonify({
        "message": f"Saved — {attended} players marked as attended" + (f", {len(created)} new players created" if created else ""),
        "attended": attended, "updated": updated,
        # Shown once for the admin to copy; never stored or logged in plain text.
        "new_players": created,
        **_state(slot, window),
    })


@offline_bp.route("/matches/<slot_id>/teams", methods=["GET"])
@jwt_required()
def final_teams(slot_id):
    """Everyone can see a match's final teams — but only once they're final:
    the live auction has finished, or the offline teams have been saved."""
    if not get_current_user():
        return jsonify({"error": "Access denied"}), 403
    slot, window = _match(slot_id)
    doc = _team_doc(window) if _is_offline(window) else None
    if doc:
        return jsonify({"source": "offline", "teams": [{k: v for k, v in t.items() if k != "tournament_team_id"}
                                                       for t in _teams_out(doc)]})
    auction = _real_auction(window)
    if not auction or auction["status"] != "completed":
        return jsonify({"error": "The teams aren't final yet"}), 404
    from .auction import build_auction_payload
    payload = build_auction_payload(str(auction["_id"]))
    out = []
    for side, key in (("A", "captain_a"), ("B", "captain_b")):
        c = payload.get(key) or {}
        out.append({"side": side, "name": c.get("team_name") or f"{c.get('name', '?')}'s team", "jersey": c.get("jersey") or "",
                    "captain_id": c.get("captain_id"),
                    "players": [{"id": c.get("captain_id"), "name": c.get("name"), "captain": True}]
                    + [{"id": p.get("user_id"), "name": p.get("name"), "captain": False} for p in c.get("roster") or []]})
    return jsonify({"source": "auction", "teams": out})
