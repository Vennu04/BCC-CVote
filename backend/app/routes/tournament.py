from flask import Blueprint, request, jsonify
from flask_jwt_extended import jwt_required, get_jwt_identity
from bson import ObjectId
from bson.errors import InvalidId
from pymongo.errors import DuplicateKeyError
from datetime import datetime, timedelta
import pytz

from .. import mongo
from ..utils.auth import admin_required, admin_only_required, get_current_user, is_staff
from ..utils.audit import log_action
from ..utils.time_utils import IST, now_ist, utcnow, utc_to_ist, format_ist
from ..services.tournaments import COMPLETED, DRAFT, ONGOING, TournamentError, check_vice, link_master_teams, master_team, require_editable, stages_of
from .admin import _window_info, _window_status

tournament_bp = Blueprint("tournament", __name__)


@tournament_bp.errorhandler(TournamentError)
def _tournament_refused(e):
    return jsonify({"error": str(e), **e.extra}), e.status

DEFAULT_GROUPS = ["A", "B", "C"]
DEFAULT_TOURNAMENT_NAME = "BCC Tournament 2026"


# ── Tournaments ────────────────────────────────────────────────────────────────
# Teams and fixtures belong to a tournament; exactly one is "active" (the
# current one) and every page works on it. When a tournament is over, an admin
# starts a new one with its own groups (A/B/C/D… whatever is needed) and the
# old one is kept, read-only, as history — no developer or build involved.
# The very first call adopts everything that existed before tournaments did
# into a default tournament, so nothing is lost.

def _clean_groups(raw):
    groups, seen = [], set()
    for g in raw or []:
        g = " ".join(str(g).split()).upper()
        if not g or len(g) > 12 or not all(ch.isalnum() or ch == " " for ch in g):
            raise ValueError("Group names must be 1–12 letters or numbers (e.g. A, B, C or D)")
        if g not in seen:
            seen.add(g)
            groups.append(g)
    if not groups:
        raise ValueError("A tournament needs at least one group")
    return groups


def current_tournament():
    t = mongo.db.tournaments.find_one({"status": "active"}, sort=[("created_at", -1)])
    if t:
        return t
    if mongo.db.tournaments.count_documents({}) == 0:
        groups = sorted(set(mongo.db.tournament_teams.distinct("group"))) or DEFAULT_GROUPS
        # Upsert on a fixed marker (unique index) so two first requests at once
        # can't create two default tournaments.
        try:
            mongo.db.tournaments.update_one({"seed": "initial"}, {"$setOnInsert": {
                "name": DEFAULT_TOURNAMENT_NAME, "groups": groups, "status": "active", "created_at": datetime.utcnow(),
            }}, upsert=True)
        except DuplicateKeyError:
            pass
        tid = mongo.db.tournaments.find_one({"seed": "initial"})["_id"]
        for coll in (mongo.db.tournament_teams, mongo.db.tournament_fixtures):
            coll.update_many({"tournament_id": {"$exists": False}}, {"$set": {"tournament_id": tid}})
        return mongo.db.tournaments.find_one({"_id": tid})
    # Between tournaments: show the last one played, not a draft in the making.
    return mongo.db.tournaments.find_one({"status": {"$ne": DRAFT}}, sort=[("created_at", -1)]) \
        or mongo.db.tournaments.find_one(sort=[("created_at", -1)])


def _tournament_for_request():
    """?tournament_id= picks an older tournament (read-only history); else the current one."""
    tid = _object_id(request.args.get("tournament_id")) if request.args.get("tournament_id") else None
    if tid:
        t = mongo.db.tournaments.find_one({"_id": tid})
        if t:
            return t
    return current_tournament()


def _tournament_to_dict(t):
    return {"id": str(t["_id"]), "name": t["name"], "groups": t.get("groups") or DEFAULT_GROUPS,
            "status": t.get("status", "finished"), "season": t.get("season"), "format": t.get("format") or "group_knockout",
            "start_date": t.get("start_date"), "end_date": t.get("end_date"), "archived": bool(t.get("archived")),
            "team_count": mongo.db.tournament_teams.count_documents({"tournament_id": t["_id"]})}


def _12h_display(value):
    try:
        return datetime.strptime(value, "%H:%M").strftime("%I:%M %p")
    except (TypeError, ValueError):
        return None


class ScheduleError(Exception):
    """A fixture's date/time/voting-open combination can't be scheduled —
    the message is safe to show admin verbatim."""

    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def _object_id(raw):
    try:
        return ObjectId(raw)
    except (InvalidId, TypeError):
        return None


def _parse_voting_opens(raw):
    """Admin-picked "voting opens" moment ("YYYY-MM-DDTHH:MM", IST, straight
    from an <input type="datetime-local">) as a naive UTC datetime, or None
    when blank — blank means "open right away", the pre-scheduling default."""
    if not raw:
        return None
    try:
        return IST.localize(datetime.fromisoformat(raw)).astimezone(pytz.utc).replace(tzinfo=None)
    except (TypeError, ValueError):
        raise ScheduleError("voting_opens_at must look like 2026-08-15T09:00")


# A fixture only becomes a real votable/auctionable match once it has a date —
# this creates the same match_slots + voting_windows documents the manual
# admin.py add_slot()/set_window() flow would (so it shows up on the Window
# Dashboard and the Auction page's "Compare Available Slots" exactly like any
# other match), but triggered automatically from saving the fixture instead
# of two separate manual admin actions. Voting opens at voting_opens_at when
# admin picked one (a scheduled open), otherwise immediately, and always
# closes at the fixture's own kickoff time, so no separate close-time picker
# is needed in the Tournament admin UI.
#
# Also handles rescheduling: once a fixture already has a slot, changing its
# date/time/voting-open moves that same slot and its active window instead of
# leaving them stuck on the original date. Refused once an auction exists for
# the window, since that auction's voter pool was derived from the window.
# Every validation happens before the first write, so a refusal leaves
# everything untouched.
def _sync_match_slot_and_window(fixture, team1, team2, voting_opens_at=None):
    if not fixture.get("date"):
        return None

    try:
        match_dt = datetime.fromisoformat(fixture["date"])
    except ValueError:
        raise ScheduleError("date must look like 2026-08-15")
    time_str = fixture.get("time")
    if time_str:
        try:
            hh, mm = time_str.split(":")
            match_dt = match_dt.replace(hour=int(hh), minute=int(mm))
        except ValueError:
            time_str = None
    if not time_str:
        match_dt = match_dt.replace(hour=23, minute=59)  # end of match day, no kickoff time given

    now = utcnow()
    closes_at = IST.localize(match_dt).astimezone(pytz.utc).replace(tzinfo=None)

    slot = None
    window = None
    slot_oid = _object_id(fixture.get("match_slot_id"))
    if slot_oid:
        slot = mongo.db.match_slots.find_one({"_id": slot_oid})
    if slot:
        window = mongo.db.voting_windows.find_one({"slot_id": str(slot["_id"]), "is_active": True})
        if window and window.get("is_cancelled"):
            # A called-off match: scheduling it again starts a fresh window
            # (fresh votes, fresh auction) — checked BEFORE the auction rule,
            # or a match called off after its auction could never move.
            window = None
        elif window and mongo.db.auctions.find_one({"window_id": str(window["_id"])}):
            raise ScheduleError(
                "An auction already exists for this match — its date/time can no longer be changed", 409
            )

    if voting_opens_at is not None:
        opens_at = voting_opens_at
        if opens_at >= closes_at:
            raise ScheduleError("Voting must open before the match starts")
    else:
        # Keep an already-scheduled open time when only the kickoff moved;
        # otherwise open right now.
        opens_at = window["opens_at"] if window and window["opens_at"] < closes_at else now
        if closes_at <= opens_at:
            # Fixture date/time is already in the past (or right now) — give it a
            # short real window rather than opening a voting window that's
            # instantly closed and unusable.
            closes_at = opens_at + timedelta(hours=6)

    end_str = fixture.get("end_time") if time_str else None
    start_display = _12h_display(time_str) or ""
    end_display = _12h_display(end_str) if end_str else None
    slot_fields = {
        "day": datetime.fromisoformat(fixture["date"]).strftime("%A"),
        "time_of_day": "Evening" if (time_str and int(time_str.split(":")[0]) >= 16) else "Morning",
        "match_time": f"{start_display} – {end_display}" if start_display and end_display else start_display,
        "start_time": time_str,
        "end_time": end_str if end_display else None,
        "description": fixture.get("venue") or "",
        "match_date": fixture["date"],
        "team_a_id": str(team1["_id"]), "team_a_name": team1["name"],
        "team_b_id": str(team2["_id"]), "team_b_name": team2["name"],
    }
    if slot:
        mongo.db.match_slots.update_one({"_id": slot["_id"]}, {"$set": {**slot_fields, "is_active": True}})
        slot_id = slot["_id"]
    else:
        last_slot = mongo.db.match_slots.find_one(sort=[("slot_number", -1)])
        slot_id = mongo.db.match_slots.insert_one({
            **slot_fields,
            "slot_number": (last_slot["slot_number"] + 1) if last_slot else 1,
            "is_adhoc": True,
            "is_active": True,
            "created_at": now,
            "group": fixture["group"],
            "tournament_fixture_id": str(fixture["_id"]),
        }).inserted_id

    if window:
        mongo.db.voting_windows.update_one(
            {"_id": window["_id"]},
            {"$set": {"opens_at": opens_at, "closes_at": closes_at}, "$unset": {"closed_early": ""}},
        )
    else:
        mongo.db.voting_windows.update_many({"slot_id": str(slot_id)}, {"$set": {"is_active": False}})
        mongo.db.voting_windows.insert_one({
            "slot_id": str(slot_id),
            "opens_at": opens_at,
            "closes_at": closes_at,
            "is_active": True,
            "created_at": now,
        })
    mongo.db.tournament_fixtures.update_one(
        {"_id": fixture["_id"]}, {"$set": {"match_slot_id": str(slot_id)}}
    )
    return str(slot_id)


def _captain_names(teams):
    ids = [ObjectId(t[f]) for t in teams for f in ("captain_id", "vice_captain_id") if ObjectId.is_valid(t.get(f) or "")]
    return {str(u["_id"]): u["name"] for u in mongo.db.users.find({"_id": {"$in": ids}}, {"name": 1})} if ids else {}


def _team_to_dict(t, captain_names=None):
    cid = t.get("captain_id")
    return {"id": str(t["_id"]), "name": t["name"], "group": t.get("group"),
            "team_id": str(t["team_id"]) if t.get("team_id") else None, "vice_captain_id": t.get("vice_captain_id"),
            "vice_captain_name": (captain_names or {}).get(t.get("vice_captain_id")),
            "captain_id": cid, "captain_name": (captain_names or {}).get(cid) if cid else None,
            "jersey": t.get("jersey") or ""}


# Matches store a denormalised copy of each team's name (match_slots
# team_a_name/team_b_name) — keep every match of this team in step when it's
# renamed, and keep the captain's own team_name (shown on their profile, and
# the fallback for spotting captains) in step with the team.
def _sync_team_everywhere(team):
    tid = str(team["_id"])
    mongo.db.match_slots.update_many({"team_a_id": tid}, {"$set": {"team_a_name": team["name"]}})
    mongo.db.match_slots.update_many({"team_b_id": tid}, {"$set": {"team_b_name": team["name"]}})
    # A draft's captains keep showing their team of the current tournament.
    tour = mongo.db.tournaments.find_one({"_id": team.get("tournament_id")}) or {}
    if tour.get("status", ONGOING) == ONGOING and ObjectId.is_valid(team.get("captain_id") or ""):
        mongo.db.users.update_one({"_id": ObjectId(team["captain_id"])}, {"$set": {"team_name": team["name"].upper()}})


# Where each fixture is on the way to an auction — voting window state plus
# the linked auction, resolved for all fixtures in two queries (windows, then
# auctions) rather than a lookup per fixture. Reuses the Window Dashboard's own
# status labels ("scheduled" / "open" / "closed" / "cancelled" /
# "auction_completed") so both pages always agree; None when the fixture has no
# schedule yet (or its slot was since removed).
def _schedule_info_by_fixture(fixtures):
    slot_ids = [f["match_slot_id"] for f in fixtures if f.get("match_slot_id")]
    if not slot_ids:
        return {}
    windows = {
        w["slot_id"]: w
        for w in mongo.db.voting_windows.find({"slot_id": {"$in": slot_ids}, "is_active": True})
    }
    auction_by_window = {}
    window_ids = [str(w["_id"]) for w in windows.values()]
    if window_ids:
        for a in mongo.db.auctions.find({"window_id": {"$in": window_ids}}).sort("created_at", -1):
            auction_by_window.setdefault(a["window_id"], a)

    info = {}
    for f in fixtures:
        window = windows.get(f.get("match_slot_id"))
        if not window:
            continue
        window_info = _window_info(window)
        auction = auction_by_window.get(str(window["_id"]))
        info[str(f["_id"])] = {
            "window_status": _window_status(window, window_info, auction),
            # datetime-local's own format, so the admin form can prefill it as-is
            "voting_opens_at": utc_to_ist(window["opens_at"]).strftime("%Y-%m-%dT%H:%M"),
            "voting_opens_display": format_ist(window["opens_at"]),
            "voting_closes_display": format_ist(window["closes_at"]),
            "auction_id": str(auction["_id"]) if auction else None,
            "auction_status": auction["status"] if auction else None,
            # "Auction done offline": the match stays in its group and in
            # history, it just never gets a live auction.
            "auction_offline": window.get("auction_mode") == "offline",
            "offline_teams_saved": bool(window.get("offline_teams_saved_at")),
        }
    return info


def _fixture_to_dict(f, teams_by_id, schedule=None):
    team1 = teams_by_id.get(str(f["team1_id"]))
    team2 = teams_by_id.get(str(f["team2_id"]))
    return {
        "id": str(f["_id"]),
        "group": f["group"],
        "stage_key": f.get("stage_key"),
        "match_number": f["match_number"],
        "team1_id": str(f["team1_id"]),
        "team2_id": str(f["team2_id"]),
        "team1_name": team1["name"] if team1 else "Unknown",
        "team2_name": team2["name"] if team2 else "Unknown",
        "date": f.get("date"),
        "time": f.get("time"),
        "end_time": f.get("end_time"),
        "venue": f.get("venue"),
        "result": f.get("result"),
        "result_outcome": f.get("result_outcome"),
        "result_note": f.get("result_note"),
        "match_slot_id": f.get("match_slot_id"),
        "called_off": f.get("called_off") or [],
        **(schedule or {}),
    }


@tournament_bp.route("/tournament/teams", methods=["GET"])
@jwt_required()
def list_teams():
    t = _tournament_for_request()
    teams = list(mongo.db.tournament_teams.find({"tournament_id": t["_id"]}).sort([("group", 1), ("name", 1)]))
    names = _captain_names(teams)
    return jsonify({"teams": [_team_to_dict(x, names) for x in teams], "tournament": _tournament_to_dict(t)})


@tournament_bp.route("/tournament/fixtures", methods=["GET"])
@jwt_required()
def list_fixtures():
    t = _tournament_for_request()
    teams_by_id = {str(x["_id"]): x for x in mongo.db.tournament_teams.find({"tournament_id": t["_id"]})}
    fixtures = list(mongo.db.tournament_fixtures.find({"tournament_id": t["_id"]}).sort([("group", 1), ("match_number", 1)]))
    schedules = _schedule_info_by_fixture(fixtures)
    return jsonify({
        "fixtures": [_fixture_to_dict(f, teams_by_id, schedules.get(str(f["_id"]))) for f in fixtures]
    })


@tournament_bp.route("/admin/tournament/teams", methods=["POST"])
@admin_required
def create_team():
    data = request.get_json() or {}
    name = (data.get("name") or "").strip()
    group = " ".join((data.get("group") or "").split()).upper()
    t = current_tournament()
    require_editable(t)
    if not name or group not in t["groups"]:
        return jsonify({"error": f"name and a group ({', '.join(t['groups'])}) are required"}), 400
    if mongo.db.tournament_teams.find_one({"name": name, "tournament_id": t["_id"]}):
        return jsonify({"error": "A team with this name already exists in this tournament"}), 400
    link_master_teams()
    team = master_team(name)
    if mongo.db.tournament_teams.find_one({"team_id": team["_id"], "tournament_id": t["_id"]}):
        return jsonify({"error": "A team with this name already exists in this tournament"}), 400
    doc = {"name": name, "team_id": team["_id"], "group": group, "tournament_id": t["_id"], "created_at": datetime.utcnow()}
    doc["_id"] = mongo.db.tournament_teams.insert_one(doc).inserted_id
    return jsonify({"team": _team_to_dict(doc)}), 201


@tournament_bp.route("/admin/tournament/teams/<team_id>", methods=["PUT"])
@admin_required
def update_team(team_id):
    team_oid = _object_id(team_id)
    if not team_oid:
        return jsonify({"error": "Team not found"}), 404
    data = request.get_json() or {}
    updates = {}
    if "name" in data:
        name = (data["name"] or "").strip()
        if not name:
            return jsonify({"error": "name cannot be empty"}), 400
        updates["name"] = name
    existing = mongo.db.tournament_teams.find_one({"_id": team_oid})
    if not existing:
        return jsonify({"error": "Team not found"}), 404
    tour = mongo.db.tournaments.find_one({"_id": existing.get("tournament_id")}) or current_tournament()
    require_editable(tour)
    if "name" in updates and updates["name"].casefold() != existing["name"].casefold():
        # Renaming a team renames its master entry too, unless that name is
        # already another team's — then this team would become a duplicate.
        link_master_teams()
        clash = mongo.db.teams.find_one({"key": updates["name"].casefold()})
        if clash and clash["_id"] != existing.get("team_id"):
            if mongo.db.tournament_teams.find_one({"tournament_id": tour["_id"], "team_id": clash["_id"], "_id": {"$ne": team_oid}}):
                return jsonify({"error": "A team with this name already exists in this tournament"}), 400
            updates["team_id"] = clash["_id"]
        else:
            master_id = (mongo.db.tournament_teams.find_one({"_id": team_oid}) or {}).get("team_id")
            mongo.db.teams.update_one({"_id": master_id}, {"$set": {"name": updates["name"], "key": updates["name"].casefold()}})
    if "jersey" in data:
        jersey = " ".join(str(data["jersey"] or "").split())
        if len(jersey) > 40:
            return jsonify({"error": "Jersey colour is too long (40 characters at most)"}), 400
        updates["jersey"] = jersey
    if "vice_captain_id" in data:
        check_vice(data["vice_captain_id"], data.get("captain_id", existing.get("captain_id")))
        updates["vice_captain_id"] = data["vice_captain_id"] or None
    if "group" in data:
        group = " ".join((data["group"] or "").split()).upper()
        if group not in tour["groups"]:
            return jsonify({"error": f"group must be one of {', '.join(tour['groups'])}"}), 400
        updates["group"] = group
    if "captain_id" in data:
        cid = data["captain_id"] or None
        if cid:
            captain = mongo.db.users.find_one({"_id": ObjectId(cid), "role": "captain", "is_active": True}) \
                if ObjectId.is_valid(cid) else None
            if not captain:
                return jsonify({"error": "Pick an active captain"}), 400
            other = mongo.db.tournament_teams.find_one({"captain_id": cid, "_id": {"$ne": team_oid},
                                                        "tournament_id": existing.get("tournament_id")})
            if other:
                return jsonify({"error": f"{captain['name']} is already captain of {other['name']}"}), 400
        updates["captain_id"] = cid
    if not updates:
        return jsonify({"error": "No fields to update"}), 400
    result = mongo.db.tournament_teams.update_one({"_id": team_oid}, {"$set": updates})
    if result.matched_count == 0:
        return jsonify({"error": "Team not found"}), 404
    team = mongo.db.tournament_teams.find_one({"_id": team_oid})
    _sync_team_everywhere(team)
    return jsonify({"success": True, "team": _team_to_dict(team, _captain_names([team]))})


@tournament_bp.route("/admin/tournament/teams/<team_id>", methods=["DELETE"])
@admin_required
def delete_team(team_id):
    team_oid = _object_id(team_id)
    if not team_oid:
        return jsonify({"error": "Team not found"}), 404
    if mongo.db.tournament_fixtures.find_one({"$or": [{"team1_id": team_oid}, {"team2_id": team_oid}]}):
        return jsonify({"error": "Cannot remove a team that has fixtures — remove its fixtures first"}), 400
    existing = mongo.db.tournament_teams.find_one({"_id": team_oid}) or {}
    tour = mongo.db.tournaments.find_one({"_id": existing.get("tournament_id")})
    if tour:
        require_editable(tour)
        for s in tour.get("stages") or []:
            if team_id in s["team_ids"]:
                return jsonify({"error": f"{existing['name']} is marked as reaching {s['name']} — untick it there first"}), 400
    result = mongo.db.tournament_teams.delete_one({"_id": team_oid})
    if result.deleted_count == 0:
        return jsonify({"error": "Team not found"}), 404
    return jsonify({"success": True})


@tournament_bp.route("/admin/tournament/fixtures", methods=["POST"])
@admin_required
def create_fixture():
    data = request.get_json() or {}
    group = " ".join((data.get("group") or "").split()).upper()
    team1_oid = _object_id(data.get("team1_id"))
    team2_oid = _object_id(data.get("team2_id"))
    tour = current_tournament()
    require_editable(tour)
    # A knockout match belongs to a stage instead of a group; the stage's name
    # is kept where the group name goes, so every screen shows it as it is.
    stage = next((s for s in stages_of(tour) if s["key"] == data.get("stage_key")), None) if data.get("stage_key") else None
    if stage:
        group = stage["name"]
        if any(str(x) not in stage["team_ids"] for x in (team1_oid, team2_oid)):
            return jsonify({"error": f"Both teams must have reached {group}"}), 400
    if (not stage and (data.get("stage_key") or group not in tour["groups"])) or not team1_oid or not team2_oid:
        return jsonify({"error": "group, team1_id, and team2_id are required"}), 400
    if team1_oid == team2_oid:
        return jsonify({"error": "A team cannot play itself"}), 400
    team1 = mongo.db.tournament_teams.find_one({"_id": team1_oid, "tournament_id": tour["_id"]})
    team2 = mongo.db.tournament_teams.find_one({"_id": team2_oid, "tournament_id": tour["_id"]})
    if not team1 or not team2:
        return jsonify({"error": "One or both teams not found in the current tournament"}), 404
    try:
        voting_opens_at = _parse_voting_opens((data.get("voting_opens_at") or "").strip())
    except ScheduleError as e:
        return jsonify({"error": str(e)}), e.status
    last = mongo.db.tournament_fixtures.find_one({"group": group, "tournament_id": tour["_id"]}, sort=[("match_number", -1)])
    match_number = (last["match_number"] + 1) if last else 1
    doc = {
        "tournament_id": tour["_id"],
        "group": group,
        **({"stage_key": stage["key"]} if stage else {}),
        "match_number": match_number,
        "team1_id": team1_oid,
        "team2_id": team2_oid,
        "date": (data.get("date") or "").strip() or None,
        "time": (data.get("time") or "").strip() or None,
        "end_time": (data.get("end_time") or "").strip() or None,
        "venue": (data.get("venue") or "").strip() or None,
        "result": None,
        "created_at": datetime.utcnow(),
    }
    doc["_id"] = mongo.db.tournament_fixtures.insert_one(doc).inserted_id
    try:
        doc["match_slot_id"] = _sync_match_slot_and_window(doc, team1, team2, voting_opens_at)
    except ScheduleError as e:
        mongo.db.tournament_fixtures.delete_one({"_id": doc["_id"]})  # nothing half-created on a bad schedule
        return jsonify({"error": str(e)}), e.status
    teams_by_id = {str(team1["_id"]): team1, str(team2["_id"]): team2}
    schedules = _schedule_info_by_fixture([doc])
    return jsonify({"fixture": _fixture_to_dict(doc, teams_by_id, schedules.get(str(doc["_id"])))}), 201


@tournament_bp.route("/admin/tournament/fixtures/<fixture_id>", methods=["PUT"])
@admin_required
def update_fixture(fixture_id):
    fixture_oid = _object_id(fixture_id)
    if not fixture_oid:
        return jsonify({"error": "Fixture not found"}), 404
    fixture = mongo.db.tournament_fixtures.find_one({"_id": fixture_oid})
    if not fixture:
        return jsonify({"error": "Fixture not found"}), 404
    tour = mongo.db.tournaments.find_one({"_id": fixture.get("tournament_id")})
    if tour:
        require_editable(tour)
    data = request.get_json() or {}
    updates = {}
    for field in ("date", "time", "end_time", "venue", "result"):
        if field in data:
            value = data[field]
            updates[field] = (value.strip() or None) if isinstance(value, str) else value
    for field in ("team1_id", "team2_id"):
        if field in data:
            oid = _object_id(data[field])
            if not oid:
                return jsonify({"error": f"Invalid {field}"}), 400
            updates[field] = oid
    voting_opens_raw = data.get("voting_opens_at")
    if not updates and "voting_opens_at" not in data:
        return jsonify({"error": "No fields to update"}), 400

    # A fixture created without a date yet may only become schedulable right
    # now, and one that already has a slot needs that slot/window moved along
    # with any change to its date, time, or voting-open time — so those
    # re-sync. The merged fixture is synced *before* the fixture's own update
    # is saved, so a refused schedule (e.g. an auction already exists) leaves
    # everything as it was. Venue/team/result-only edits never touch the
    # window (so they keep working after an auction exists); the slot's own
    # display fields just follow along.
    match_slot_id = fixture.get("match_slot_id")
    merged = {**fixture, **updates}
    team1 = mongo.db.tournament_teams.find_one({"_id": merged["team1_id"]})
    team2 = mongo.db.tournament_teams.find_one({"_id": merged["team2_id"]})
    if any(k in data for k in ("date", "time", "end_time", "voting_opens_at")):
        if team1 and team2:
            try:
                voting_opens_at = _parse_voting_opens(
                    voting_opens_raw.strip() if isinstance(voting_opens_raw, str) else None
                )
                match_slot_id = _sync_match_slot_and_window(merged, team1, team2, voting_opens_at) or match_slot_id
            except ScheduleError as e:
                return jsonify({"error": str(e)}), e.status
    elif match_slot_id and team1 and team2 and any(k in data for k in ("venue", "team1_id", "team2_id")):
        slot_oid = _object_id(match_slot_id)
        if slot_oid:
            mongo.db.match_slots.update_one({"_id": slot_oid}, {"$set": {
                "description": merged.get("venue") or "",
                "team_a_id": str(team1["_id"]), "team_a_name": team1["name"],
                "team_b_id": str(team2["_id"]), "team_b_name": team2["name"],
            }})

    if updates:
        change = {"$set": updates}
        if "result" in updates and updates["result"] != fixture.get("result"):
            # A typed result replaces the one picked in Close match.
            change["$unset"] = {k: "" for k in ("result_outcome", "result_winner_id", "result_note", "closed_at", "closed_by")}
        mongo.db.tournament_fixtures.update_one({"_id": fixture_oid}, change)
    return jsonify({"success": True, "match_slot_id": match_slot_id})


@tournament_bp.route("/admin/tournament/fixtures/<fixture_id>/call-off", methods=["POST"])
@admin_required
def call_off_fixture(fixture_id):
    """Match day, not enough players (or rain…): call the match off so it can
    be played another day. Body: {"reason": str}.

    - Attendance marked for that day is taken back (the match never
      happened), moving everyone's totals by exactly what was added.
    - The voting window is marked cancelled and retired; a completed auction
      stays as history, flagged called_off. Rescheduling starts a fresh
      window — fresh votes and a fresh auction (_sync_match_slot_and_window).
    - The fixture goes back to "Not scheduled yet" in the same group, with
      the called-off date and reason kept in its history.
    Works after the auction too, and for a match already cancelled with
    Voting windows › Cancel Match."""
    from .match_day import _record
    fixture_oid = _object_id(fixture_id)
    fixture = mongo.db.tournament_fixtures.find_one({"_id": fixture_oid}) if fixture_oid else None
    if not fixture:
        return jsonify({"error": "Fixture not found"}), 404
    tour = mongo.db.tournaments.find_one({"_id": fixture.get("tournament_id")})
    if tour:
        require_editable(tour)
    reason = " ".join(((request.get_json(silent=True) or {}).get("reason") or "").split())
    if not reason:
        return jsonify({"error": "Say why the match is called off"}), 400
    if len(reason) > 200:
        return jsonify({"error": "Keep the reason under 200 characters"}), 400
    if fixture.get("result"):
        return jsonify({"error": "This match already has a result"}), 400
    if not fixture.get("date"):
        return jsonify({"error": "This match isn't scheduled"}), 400

    slot_id = fixture.get("match_slot_id")
    window = mongo.db.voting_windows.find_one({"slot_id": slot_id, "is_active": True}) if slot_id else None
    if window and mongo.db.auctions.find_one({"window_id": str(window["_id"]), "status": {"$in": ["pending", "active"]}}):
        return jsonify({"error": "The auction for this match is still open — finish or cancel it first"}), 409

    admin, now = get_current_user(), utcnow()
    reversed_count = 0
    if window:
        wid = str(window["_id"])
        for credit in list(mongo.db.attendance_credits.find({"slot_id": slot_id, "window_id": wid})):
            key = {"slot_id": slot_id, "window_id": wid, "user_id": credit["user_id"]}
            reversed_count += 1 if _record(key, None, admin, now) else 0
        mongo.db.voting_windows.update_one({"_id": window["_id"]}, {"$set": {
            "is_cancelled": True, "is_active": False, "cancel_reason": window.get("cancel_reason") or reason,
            "cancelled_at": window.get("cancelled_at") or now, "closes_at": min(window["closes_at"], now),
        }})
        mongo.db.auctions.update_many({"window_id": wid, "status": "completed"}, {"$set": {
            "called_off": True, "called_off_at": now, "called_off_reason": reason,
        }})
    if _object_id(slot_id):
        mongo.db.match_slots.update_one({"_id": _object_id(slot_id)}, {"$set": {"is_active": False}})

    entry = {"date": fixture.get("date"), "time": fixture.get("time"), "reason": reason,
             "at": now.isoformat() + "Z", "by": admin.get("name", "Admin")}
    mongo.db.tournament_fixtures.update_one({"_id": fixture_oid}, {
        "$set": {"date": None, "time": None, "end_time": None},
        "$push": {"called_off": entry},
    })
    log_action(admin["_id"], "call_off", "tournament_fixture", fixture_id,
               old_value={"date": fixture.get("date"), "time": fixture.get("time")},
               new_value={"reason": reason, "attendance_reversed": reversed_count})
    return jsonify({"message": "Match called off — it's back in its group to be scheduled again",
                    "attendance_reversed": reversed_count, "fixture_id": fixture_id})


CLOSE_OUTCOMES = ("team1", "team2", "tie", "no_result")


def _result_text(fixture, outcome, note, teams):
    """The one-line result shown on the match card, e.g. "Alpha won · by 20 runs"."""
    if outcome in ("team1", "team2"):
        team = teams.get(str(fixture[f"{outcome}_id"]))
        text = f"{team['name'] if team else 'Unknown'} won"
    else:
        text = "Match tied" if outcome == "tie" else "No result"
    return f"{text} · {note}" if note else text


@tournament_bp.route("/admin/tournament/fixtures/<fixture_id>/close", methods=["POST"])
@admin_required
def close_fixture(fixture_id):
    """The match was played: close it with its result. Body:
    {"outcome": "team1" | "team2" | "tie" | "no_result", "note": str (optional,
    e.g. "by 20 runs")}. Calling it again on a closed match changes the result.

    Unlike call-off, nothing is taken back: attendance, the auction and its
    teams all stay. The fixture moves to Results, counts as played in its
    group and drops out of date suggestions (scheduling.py)."""
    fixture_oid = _object_id(fixture_id)
    fixture = mongo.db.tournament_fixtures.find_one({"_id": fixture_oid}) if fixture_oid else None
    if not fixture:
        return jsonify({"error": "Fixture not found"}), 404
    tour = mongo.db.tournaments.find_one({"_id": fixture.get("tournament_id")})
    if tour:
        require_editable(tour)
    data = request.get_json(silent=True) or {}
    outcome = data.get("outcome")
    if outcome not in CLOSE_OUTCOMES:
        return jsonify({"error": "Pick who won — or tied / no result"}), 400
    note = " ".join((data.get("note") or "").split())
    if len(note) > 100:
        return jsonify({"error": "Keep the score under 100 characters"}), 400
    if not fixture.get("date"):
        return jsonify({"error": "This match isn't scheduled"}), 400
    if fixture["date"] > now_ist().date().isoformat():
        return jsonify({"error": "This match hasn't been played yet — close it on match day or after"}), 400

    slot_id = fixture.get("match_slot_id")
    window = mongo.db.voting_windows.find_one({"slot_id": slot_id, "is_active": True}) if slot_id else None
    if window and mongo.db.auctions.find_one({"window_id": str(window["_id"]), "status": {"$in": ["pending", "active"]}}):
        return jsonify({"error": "The auction for this match is still open — finish it first"}), 409

    teams = {str(t["_id"]): t for t in mongo.db.tournament_teams.find(
        {"_id": {"$in": [fixture["team1_id"], fixture["team2_id"]]}})}
    result = _result_text(fixture, outcome, note, teams)
    admin, now = get_current_user(), utcnow()
    winner_id = str(fixture[f"{outcome}_id"]) if outcome in ("team1", "team2") else None
    mongo.db.tournament_fixtures.update_one({"_id": fixture_oid}, {"$set": {
        "result": result, "result_outcome": outcome, "result_winner_id": winner_id, "result_note": note or None,
        "closed_at": now, "closed_by": admin.get("name", "Admin"),
    }})
    log_action(admin["_id"], "close", "tournament_fixture", fixture_id,
               old_value={"result": fixture.get("result")}, new_value={"result": result, "outcome": outcome})
    return jsonify({"message": "Match closed", "result": result, "fixture_id": fixture_id})


@tournament_bp.route("/admin/tournament/fixtures/<fixture_id>/reopen", methods=["POST"])
@admin_required
def reopen_fixture(fixture_id):
    """Closed by mistake: clear the result so the match is open again."""
    fixture_oid = _object_id(fixture_id)
    fixture = mongo.db.tournament_fixtures.find_one({"_id": fixture_oid}) if fixture_oid else None
    if not fixture:
        return jsonify({"error": "Fixture not found"}), 404
    tour = mongo.db.tournaments.find_one({"_id": fixture.get("tournament_id")})
    if tour:
        require_editable(tour)
    if not fixture.get("result"):
        return jsonify({"error": "This match isn't closed"}), 400
    mongo.db.tournament_fixtures.update_one({"_id": fixture_oid}, {"$set": {"result": None}, "$unset": {
        "result_outcome": "", "result_winner_id": "", "result_note": "", "closed_at": "", "closed_by": ""}})
    log_action(get_current_user()["_id"], "reopen", "tournament_fixture", fixture_id,
               old_value={"result": fixture.get("result")}, new_value={"result": None})
    return jsonify({"message": "Match reopened", "fixture_id": fixture_id})


@tournament_bp.route("/admin/tournament/fixtures/<fixture_id>", methods=["DELETE"])
@admin_required
def delete_fixture(fixture_id):
    fixture_oid = _object_id(fixture_id)
    if not fixture_oid:
        return jsonify({"error": "Fixture not found"}), 404
    fixture = mongo.db.tournament_fixtures.find_one({"_id": fixture_oid})
    if not fixture:
        return jsonify({"error": "Fixture not found"}), 404
    tour = mongo.db.tournaments.find_one({"_id": fixture.get("tournament_id")})
    if tour:
        require_editable(tour)
    mongo.db.tournament_fixtures.delete_one({"_id": fixture_oid})
    # A match that never reached an auction goes with its fixture; otherwise
    # players would keep voting for a match that no longer exists. Played ones
    # stay, so their attendance and teams can still be looked up.
    slot_id = fixture.get("match_slot_id")
    if _object_id(slot_id) and not mongo.db.auctions.find_one({"slot_id": slot_id}) and not mongo.db.voting_windows.find_one(
            {"slot_id": slot_id, "closes_at": {"$lt": utcnow()}}):
        mongo.db.match_slots.update_one({"_id": _object_id(slot_id)}, {"$set": {"is_active": False}})
        mongo.db.voting_windows.update_many({"slot_id": slot_id}, {"$set": {"is_active": False}})
    return jsonify({"success": True})


@tournament_bp.route("/tournaments", methods=["GET"])
@jwt_required()
def list_tournaments():
    current = current_tournament()
    # Drafts are an admin's work in progress; players don't see them.
    seen = {} if is_staff(get_current_user()) else {"status": {"$ne": DRAFT}}
    all_t = list(mongo.db.tournaments.find(seen).sort("created_at", -1))
    return jsonify({"current_id": str(current["_id"]), "tournaments": [_tournament_to_dict(t) for t in all_t]})


@tournament_bp.route("/admin/tournaments", methods=["POST"])
@admin_only_required
def start_tournament():
    """Finish the current tournament and start a new one.
    Body: {"name", "groups": ["A","B",...], "copy_teams": bool} — copy_teams
    brings over the current tournament's teams, groups and captains."""
    data = request.get_json(silent=True) or {}
    name = " ".join((data.get("name") or "").split())
    if not name:
        return jsonify({"error": "Give the tournament a name"}), 400
    try:
        groups = _clean_groups(data.get("groups"))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    old = current_tournament()
    now = datetime.utcnow()
    # Finish the old one first: only one may be ongoing at any moment.
    old_status = old.get("status")
    if old_status == ONGOING:
        mongo.db.tournaments.update_one({"_id": old["_id"]}, {"$set": {"status": COMPLETED, "finished_at": now}})
    try:
        new_id = mongo.db.tournaments.insert_one(
            {"name": name, "groups": groups, "status": ONGOING, "created_at": now}).inserted_id
    except DuplicateKeyError:
        return jsonify({"error": "Another admin just started a tournament — reload and check"}), 409
    link_master_teams()
    copied = 0
    if data.get("copy_teams"):
        for team in mongo.db.tournament_teams.find({"tournament_id": old["_id"]}):
            group = team["group"] if team.get("group") in groups else groups[0]
            mongo.db.tournament_teams.insert_one({
                "name": team["name"], "team_id": team["team_id"], "group": group, "captain_id": team.get("captain_id"),
                "tournament_id": new_id, "created_at": now,
            })
            copied += 1
    log_action(get_jwt_identity(), "create", "tournament", str(new_id),
               old_value={"finished": str(old["_id"])}, new_value={"name": name, "groups": groups, "copied_teams": copied})
    return jsonify({"tournament": _tournament_to_dict(mongo.db.tournaments.find_one({"_id": new_id})),
                    "copied_teams": copied}), 201


@tournament_bp.route("/admin/tournaments/<tournament_id>", methods=["PUT"])
@admin_required
def update_tournament(tournament_id):
    """Rename a tournament or change its groups (add any; remove only an empty one)."""
    t = mongo.db.tournaments.find_one({"_id": _object_id(tournament_id)}) if _object_id(tournament_id) else None
    if not t:
        return jsonify({"error": "Tournament not found"}), 404
    require_editable(t)
    data = request.get_json(silent=True) or {}
    updates = {}
    if "name" in data:
        name = " ".join((data.get("name") or "").split())
        if not name:
            return jsonify({"error": "Give the tournament a name"}), 400
        updates["name"] = name
    if "groups" in data:
        try:
            groups = _clean_groups(data.get("groups"))
        except ValueError as e:
            return jsonify({"error": str(e)}), 400
        for removed in set(t.get("groups") or []) - set(groups):
            if mongo.db.tournament_teams.find_one({"tournament_id": t["_id"], "group": removed}):
                return jsonify({"error": f"Group {removed} still has teams — move or remove them first"}), 400
        updates["groups"] = groups
    if not updates:
        return jsonify({"error": "Nothing to change"}), 400
    mongo.db.tournaments.update_one({"_id": t["_id"]}, {"$set": updates})
    return jsonify({"tournament": _tournament_to_dict(mongo.db.tournaments.find_one({"_id": t["_id"]}))})
