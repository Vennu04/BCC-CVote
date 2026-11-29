"""Setting a tournament up and moving it through its life: drafts, status, the
master team list, bulk teams, groups, stages and carrying teams forward. Day to
day fixtures stay in tournament.py."""
import random
import string
from datetime import date

from bson import ObjectId
from flask import Blueprint, jsonify, request
from flask_jwt_extended import get_jwt_identity, jwt_required
from pymongo import UpdateOne
from pymongo.errors import DuplicateKeyError

from .. import mongo
from ..services.tournaments import (
    COMPLETED, DRAFT, FORMATS, ONGOING, TournamentError, check_captain, check_vice, clean_name, clean_stage_name,
    insert_teams, link_master_teams, master_team, require_editable, stages_of,
)
from ..utils.audit import log_action
from ..utils.auth import admin_only_required, admin_required, get_current_user, is_staff
from ..utils.time_utils import utcnow
from .tournament import _captain_names, _clean_groups, _sync_team_everywhere, _team_to_dict, _tournament_to_dict

tournament_setup_bp = Blueprint("tournament_setup", __name__)
MODES = ("all", "qualified", "selected")


@tournament_setup_bp.errorhandler(TournamentError)
def _refused(e):
    return jsonify({"error": str(e), **e.extra}), e.status


def _body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise TournamentError("Nothing was sent")
    return data


def _tournament(tid, editable=True):
    t = mongo.db.tournaments.find_one({"_id": ObjectId(tid)}) if ObjectId.is_valid(tid or "") else None
    if not t:
        raise TournamentError("Tournament not found", 404)
    if editable:
        require_editable(t)
    return t


def _oids(raw, what):
    if not isinstance(raw, list) or not all(isinstance(x, str) and ObjectId.is_valid(x) for x in raw):
        raise TournamentError(f"{what} must be a list")
    return [ObjectId(x) for x in dict.fromkeys(raw)]


def _teams(t):
    return list(mongo.db.tournament_teams.find({"tournament_id": t["_id"]}).sort([("group", 1), ("name", 1)]))


def _full(t):
    teams = _teams(t)
    names = _captain_names(teams)
    return {"tournament": {**_tournament_to_dict(t), "stages": stages_of(t)}, "teams": [_team_to_dict(x, names) for x in teams]}


def _log(action, tid, new=None, old=None):
    log_action(get_jwt_identity(), action, "tournament", str(tid), old_value=old, new_value=new)


def _details(data):
    out = {}
    if "name" in data:
        out["name"] = clean_name(data["name"], "tournament")
    if "season" in data:
        out["season"] = " ".join(str(data["season"] or "").split())[:20] or None
    for f in ("start_date", "end_date"):
        if f in data:
            try:
                out[f] = date.fromisoformat(data[f]).isoformat() if data[f] else None
            except (TypeError, ValueError):
                raise TournamentError("Dates must look like 2026-12-05")
    if "format" in data:
        if data["format"] not in FORMATS:
            raise TournamentError("Choose a format: league, or groups and knockout")
        out["format"] = data["format"]
    if "groups" in data:
        try:
            out["groups"] = _clean_groups(data["groups"])
        except (ValueError, TypeError) as e:
            raise TournamentError(str(e))
    return out


def _check_dates(doc):
    if doc.get("start_date") and doc.get("end_date") and doc["end_date"] < doc["start_date"]:
        raise TournamentError("The end date is before the start date")


# ── One tournament ───────────────────────────────────────────────────────────

@tournament_setup_bp.route("/admin/tournaments/draft", methods=["POST"])
@admin_only_required
def create_draft():
    """A new tournament that changes nothing for anyone until it's started."""
    data = _details(_body())
    if "name" not in data:
        raise TournamentError("Give the tournament a name")
    doc = {"season": None, "start_date": None, "end_date": None, "format": "group_knockout", "groups": ["A", "B"],
           **data, "status": DRAFT, "created_at": utcnow()}
    _check_dates(doc)
    if mongo.db.tournaments.find_one({"name": doc["name"], "season": doc["season"]}):
        raise TournamentError("There is already a tournament with this name and season")
    doc["_id"] = mongo.db.tournaments.insert_one(doc).inserted_id
    _log("create_draft", doc["_id"], {"name": doc["name"]})
    return jsonify(_full(doc)), 201


@tournament_setup_bp.route("/tournaments/<tid>", methods=["GET"])
@jwt_required()
def get_tournament(tid):
    t = _tournament(tid, editable=False)
    if t["status"] == DRAFT and not is_staff(get_current_user()):
        raise TournamentError("Tournament not found", 404)
    return jsonify(_full(t))


@tournament_setup_bp.route("/admin/tournaments/<tid>/details", methods=["PUT"])
@admin_required
def save_details(tid):
    t = _tournament(tid)
    data = _details(_body())
    _check_dates({**t, **data})
    for gone in set(t.get("groups") or []) - set(data.get("groups", t.get("groups") or [])):
        _refuse_group_in_use(t, gone)
    if data:
        mongo.db.tournaments.update_one({"_id": t["_id"]}, {"$set": data})
        _log("update", t["_id"], data)
    return jsonify(_full(_tournament(tid)))


@tournament_setup_bp.route("/admin/tournaments/<tid>/status", methods=["PUT"])
@admin_only_required
def set_status(tid):
    """Body: {"status": "ongoing"|"completed", "finish_current": bool}. Only one
    tournament is ever ongoing; starting a second needs finish_current."""
    t = _tournament(tid, editable=False)
    data = _body()
    wanted = {"ongoing": ONGOING, "completed": COMPLETED}.get(data.get("status"))
    if not wanted:
        raise TournamentError("Status must be ongoing or completed")
    if t["status"] == wanted:
        return jsonify(_full(t))
    now = utcnow()
    if wanted == COMPLETED:
        if t["status"] == DRAFT:
            raise TournamentError("A draft hasn't been played — start it, or delete it")
        mongo.db.tournaments.update_one({"_id": t["_id"]}, {"$set": {"status": COMPLETED, "finished_at": now}})
    else:
        if t["status"] == DRAFT and mongo.db.tournament_teams.count_documents({"tournament_id": t["_id"]}) < 2:
            raise TournamentError("Add at least two teams before starting")
        current = mongo.db.tournaments.find_one({"status": ONGOING})
        if current and data.get("finish_current") is not True:
            raise TournamentError(f"{current['name']} is still ongoing. Only one tournament can be ongoing.", 409,
                                  ongoing={"id": str(current["_id"]), "name": current["name"]})
        if current:
            mongo.db.tournaments.update_one({"_id": current["_id"]}, {"$set": {"status": COMPLETED, "finished_at": now}})
        try:
            mongo.db.tournaments.update_one({"_id": t["_id"]}, {
                "$set": {"status": ONGOING, "started_at": now, "archived": False}, "$unset": {"finished_at": ""}})
        except DuplicateKeyError:
            if current:
                mongo.db.tournaments.update_one({"_id": t["_id"]}, {"$set": {"status": t["status"]}})
            raise TournamentError("Another admin just started a tournament — reload and check", 409)
        for team in _teams(t):  # captains' profiles show their team of the current tournament
            _sync_team_everywhere(team)
    _log("status", t["_id"], {"status": data["status"], "finished_current": bool(data.get("finish_current"))}, {"status": t["status"]})
    return jsonify(_full(_tournament(tid, editable=False)))


@tournament_setup_bp.route("/admin/tournaments/<tid>/archive", methods=["PUT"])
@admin_only_required
def archive(tid):
    t = _tournament(tid, editable=False)
    on = _body().get("archived")
    if not isinstance(on, bool):
        raise TournamentError("archived must be true or false")
    if t["status"] != COMPLETED:
        raise TournamentError("Only a completed tournament can be archived")
    mongo.db.tournaments.update_one({"_id": t["_id"]}, {"$set": {"archived": on}})
    return jsonify(_full(_tournament(tid, editable=False)))


@tournament_setup_bp.route("/admin/tournaments/<tid>", methods=["DELETE"])
@admin_only_required
def delete_draft(tid):
    t = _tournament(tid, editable=False)
    if t["status"] != DRAFT or mongo.db.tournament_fixtures.find_one({"tournament_id": t["_id"]}):
        raise TournamentError("Only a draft without matches can be deleted")
    mongo.db.tournament_teams.delete_many({"tournament_id": t["_id"]})
    mongo.db.tournaments.delete_one({"_id": t["_id"], "status": DRAFT})
    _log("delete_draft", t["_id"], old={"name": t["name"]})
    return jsonify({"success": True})


# ── Teams ────────────────────────────────────────────────────────────────────

@tournament_setup_bp.route("/admin/teams", methods=["GET"])
@admin_required
def list_master_teams():
    link_master_teams()
    return jsonify({"teams": [{"id": str(t["_id"]), "name": t["name"]} for t in mongo.db.teams.find().sort("name", 1)]})


@tournament_setup_bp.route("/admin/tournaments/<tid>/teams", methods=["POST"])
@admin_required
def add_team(tid):
    """Body: {"name", "group"?, "captain_id"?, "vice_captain_id"?} — reuses the
    master team of that name, or creates it."""
    t = _tournament(tid)
    data = _body()
    name = clean_name(data.get("name"), "team")
    group = _group(t, data.get("group"))
    captain, vice = data.get("captain_id") or None, data.get("vice_captain_id") or None
    check_captain(captain, t["_id"])
    check_vice(vice, captain)
    link_master_teams()
    team = master_team(name)
    _refuse_if_in(t, [team["_id"]])
    doc = {"tournament_id": t["_id"], "team_id": team["_id"], "name": team["name"], "group": group,
           "captain_id": captain, "vice_captain_id": vice, "created_at": utcnow()}
    insert_teams([doc])
    if t["status"] == ONGOING:
        _sync_team_everywhere(doc)
    _log("add_team", t["_id"], {"team": team["name"]})
    return jsonify(_full(t)), 201


@tournament_setup_bp.route("/admin/tournaments/<tid>/teams/bulk", methods=["POST"])
@admin_required
def add_teams_bulk(tid):
    """Body: {"team_ids": [master team ids]} — all of them or none."""
    t = _tournament(tid)
    ids = _oids(_body().get("team_ids"), "team_ids")
    if not ids:
        raise TournamentError("Tick at least one team")
    link_master_teams()
    teams = {x["_id"]: x for x in mongo.db.teams.find({"_id": {"$in": ids}})}
    if len(teams) != len(ids):
        raise TournamentError("One of these teams no longer exists — reload and try again")
    _refuse_if_in(t, ids)
    insert_teams([{"tournament_id": t["_id"], "team_id": i, "name": teams[i]["name"], "group": None, "captain_id": None,
                   "vice_captain_id": None, "created_at": utcnow()} for i in ids])
    _log("add_teams", t["_id"], {"teams": [teams[i]["name"] for i in ids]})
    return jsonify(_full(t)), 201


def _refuse_if_in(t, team_ids):
    there = [x["name"] for x in mongo.db.tournament_teams.find({"tournament_id": t["_id"], "team_id": {"$in": team_ids}})]
    if there:
        raise TournamentError(f"Already in this tournament: {', '.join(there)}", 409)


@tournament_setup_bp.route("/admin/tournaments/<tid>/clone", methods=["POST"])
@admin_required
def clone(tid):
    """Bring teams (with captains and vice-captains) from another tournament.
    Body: {"source_tournament_id", "mode": "all"|"qualified"|"selected",
    "team_ids": [...], "stage"?: key}. Qualified = the teams in that stage, or
    the first stage that has any. Teams already here are left as they are."""
    t = _tournament(tid)
    data = _body()
    source = _tournament(data.get("source_tournament_id"), editable=False)
    if source["_id"] == t["_id"]:
        raise TournamentError("Choose a different tournament to copy from")
    mode = data.get("mode")
    if mode not in MODES:
        raise TournamentError("Choose all teams, qualified teams or selected teams")
    link_master_teams()
    chosen = _teams(source)
    if mode == "qualified":
        stages = [s for s in stages_of(source) if s["team_ids"] and data.get("stage") in (None, "", s["key"])]
        if not stages:
            raise TournamentError(f"No qualified teams are marked in {source['name']} yet")
        chosen = [x for x in chosen if str(x["_id"]) in stages[0]["team_ids"]]
    elif mode == "selected":
        ids = set(_oids(data.get("team_ids"), "team_ids"))
        chosen = [x for x in chosen if x["_id"] in ids]
        if len(chosen) != len(ids) or not ids:
            raise TournamentError("Tick at least one team from that tournament")
    here = _teams(t)
    have = {x.get("team_id") for x in here}
    captains = {x.get("captain_id") for x in here}
    groups = t.get("groups") or []
    docs = []
    for x in chosen:
        if x["team_id"] in have:
            continue
        # Someone who left, or already captains a team here, isn't carried over.
        captain = x.get("captain_id")
        if captain in captains or (captain and not mongo.db.users.find_one(
                {"_id": ObjectId(captain), "role": "captain", "is_active": True})):
            captain = None
        if captain:
            captains.add(captain)
        docs.append({"tournament_id": t["_id"], "team_id": x["team_id"], "name": x["name"],
                     "group": x.get("group") if mode == "all" and x.get("group") in groups else None,
                     "captain_id": captain, "vice_captain_id": x.get("vice_captain_id") if x.get("vice_captain_id") != captain else None,
                     "created_at": utcnow()})
    insert_teams(docs)
    if t["status"] == ONGOING:
        for d in docs:
            _sync_team_everywhere(d)
    _log("clone", t["_id"], {"from": str(source["_id"]), "mode": mode, "copied": len(docs)})
    return jsonify({**_full(t), "copied": len(docs), "skipped": len(chosen) - len(docs)}), 201


# ── Groups ───────────────────────────────────────────────────────────────────

def _group(t, raw):
    group = " ".join(str(raw or "").split()).upper() or None
    if group and group not in (t.get("groups") or []):
        raise TournamentError(f"Group must be one of {', '.join(t.get('groups') or [])}")
    return group


def _refuse_group_in_use(t, group):
    if mongo.db.tournament_teams.find_one({"tournament_id": t["_id"], "group": group}):
        raise TournamentError(f"Group {group} still has teams — move them first")
    if mongo.db.tournament_fixtures.find_one({"tournament_id": t["_id"], "group": group}):
        raise TournamentError(f"Group {group} still has matches")


@tournament_setup_bp.route("/admin/tournaments/<tid>/groups", methods=["POST"])
@admin_required
def add_group(tid):
    """Body: {"name"} — adds one group. $addToSet, so two admins adding at the
    same moment both keep theirs."""
    t = _tournament(tid)
    try:
        name = _clean_groups([_body().get("name") or ""])[0]
    except ValueError as e:
        raise TournamentError(str(e))
    if name in (t.get("groups") or []):
        raise TournamentError(f"There is already a Group {name}")
    if len(t.get("groups") or []) >= 26:
        raise TournamentError("26 groups is the most a tournament can have")
    mongo.db.tournaments.update_one({"_id": t["_id"]}, {"$addToSet": {"groups": name}})
    _log("add_group", t["_id"], {"group": name})
    return jsonify({**_full(_tournament(tid)), "group": name}), 201


@tournament_setup_bp.route("/admin/tournaments/<tid>/groups/assign", methods=["POST"])
@admin_required
def assign_groups(tid):
    """Body: {"assignments": {team_id: group or null}} — all or nothing."""
    t = _tournament(tid)
    raw = _body().get("assignments")
    if not isinstance(raw, dict) or not raw:
        raise TournamentError("Tick at least one team")
    teams = {str(x["_id"]): x for x in _teams(t)}
    ops = []
    for team_id, group in raw.items():
        if team_id not in teams:
            raise TournamentError("One of these teams isn't in this tournament — reload and try again")
        group, team = _group(t, group), teams[team_id]
        if group == team.get("group"):
            continue
        if mongo.db.tournament_fixtures.find_one({"tournament_id": t["_id"], "group": team.get("group"), "$or": [
                {"team1_id": team["_id"]}, {"team2_id": team["_id"]}]}) and team.get("group"):
            raise TournamentError(f"{team['name']} has matches in Group {team['group']}, so it can't be moved")
        ops.append(UpdateOne({"_id": team["_id"]}, {"$set": {"group": group}}))
    if ops:
        mongo.db.tournament_teams.bulk_write(ops)
        _log("assign_groups", t["_id"], raw)
    return jsonify(_full(t))


@tournament_setup_bp.route("/admin/tournaments/<tid>/groups/auto", methods=["POST"])
@admin_required
def auto_groups(tid):
    """Body: {"count": N} — shuffle every team evenly into groups A, B, C…"""
    t = _tournament(tid)
    n = _body().get("count")
    teams = _teams(t)
    if not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= 26:
        raise TournamentError("Choose between 1 and 26 groups")
    if len(teams) < n:
        raise TournamentError(f"{len(teams)} teams can't fill {n} groups")
    if mongo.db.tournament_fixtures.find_one({"tournament_id": t["_id"]}):
        raise TournamentError("This tournament already has matches, so its groups can't be reshuffled", 409)
    groups = list(string.ascii_uppercase[:n])
    random.shuffle(teams)
    mongo.db.tournaments.update_one({"_id": t["_id"]}, {"$set": {"groups": groups}})
    mongo.db.tournament_teams.bulk_write([
        UpdateOne({"_id": x["_id"]}, {"$set": {"group": groups[i % n]}}) for i, x in enumerate(teams)])
    _log("auto_groups", t["_id"], {"groups": n})
    return jsonify(_full(_tournament(tid)))


@tournament_setup_bp.route("/admin/tournaments/<tid>/groups/rename", methods=["PUT"])
@admin_required
def rename_group(tid):
    t = _tournament(tid)
    data = _body()
    old = _group(t, data.get("from"))
    if not old:
        raise TournamentError("Choose a group to rename")
    try:
        new = _clean_groups([data.get("to")])[0]
    except ValueError as e:
        raise TournamentError(str(e))
    if new != old and new in t["groups"]:
        raise TournamentError(f"There is already a Group {new}")
    mongo.db.tournaments.update_one({"_id": t["_id"]}, {"$set": {"groups": [new if g == old else g for g in t["groups"]]}})
    for coll in (mongo.db.tournament_teams, mongo.db.tournament_fixtures):
        coll.update_many({"tournament_id": t["_id"], "group": old}, {"$set": {"group": new}})
    fixture_ids = [str(f["_id"]) for f in mongo.db.tournament_fixtures.find({"tournament_id": t["_id"], "group": new}, {"_id": 1})]
    mongo.db.match_slots.update_many({"tournament_fixture_id": {"$in": fixture_ids}}, {"$set": {"group": new}})
    _log("rename_group", t["_id"], {"to": new}, {"from": old})
    return jsonify(_full(_tournament(tid)))


# ── Stages ───────────────────────────────────────────────────────────────────

@tournament_setup_bp.route("/admin/tournaments/<tid>/stages", methods=["PUT"])
@admin_required
def save_stages(tid):
    """Body: {"stages": [{"key"?, "name"}]} in order — rename, add, remove."""
    t = _tournament(tid)
    raw = _body().get("stages")
    if not isinstance(raw, list) or not 1 <= len(raw) <= 8 or not all(isinstance(s, dict) for s in raw):
        raise TournamentError("Keep between 1 and 8 stages")
    old = {s["key"]: s for s in stages_of(t)}
    used, out = set(), []
    for s in raw:
        name, key = clean_stage_name(s.get("name")), s.get("key")
        if key and (key not in old or key in {x["key"] for x in out}):
            raise TournamentError("That stage no longer exists — reload and try again")
        if name.casefold() in used:
            raise TournamentError(f"There are two stages called {name}")
        used.add(name.casefold())
        if not key:
            n = 1
            while f"s{n}" in old or f"s{n}" in {x["key"] for x in out}:
                n += 1
            key = f"s{n}"
        out.append({"key": key, "name": name, "team_ids": old.get(key, {}).get("team_ids", [])})
    for key in set(old) - {s["key"] for s in out}:
        if old[key]["team_ids"] or mongo.db.tournament_fixtures.find_one({"tournament_id": t["_id"], "stage_key": key}):
            raise TournamentError(f"{old[key]['name']} has teams or matches, so it can't be removed")
    for earlier, later in zip(out, out[1:]):
        if not set(later["team_ids"]) <= set(earlier["team_ids"]):
            raise TournamentError("That order would put teams in a later stage they haven't reached")
    mongo.db.tournaments.update_one({"_id": t["_id"]}, {"$set": {"stages": out}})
    for s in out:
        if s["key"] in old and old[s["key"]]["name"] != s["name"]:
            fx = [f["_id"] for f in mongo.db.tournament_fixtures.find({"tournament_id": t["_id"], "stage_key": s["key"]}, {"_id": 1})]
            mongo.db.tournament_fixtures.update_many({"_id": {"$in": fx}}, {"$set": {"group": s["name"]}})
            mongo.db.match_slots.update_many({"tournament_fixture_id": {"$in": [str(f) for f in fx]}}, {"$set": {"group": s["name"]}})
    return jsonify(_full(_tournament(tid)))


@tournament_setup_bp.route("/admin/tournaments/<tid>/stages/<key>/teams", methods=["PUT"])
@admin_required
def save_stage_teams(tid, key):
    """Body: {"team_ids": [...]} — exactly the teams that reached this stage."""
    t = _tournament(tid)
    stages = [dict(s) for s in stages_of(t)]
    at = next((i for i, s in enumerate(stages) if s["key"] == key), None)
    if at is None:
        raise TournamentError("Stage not found", 404)
    ids = [str(i) for i in _oids(_body().get("team_ids"), "team_ids")]
    names = {str(x["_id"]): x["name"] for x in _teams(t)}
    if any(i not in names for i in ids):
        raise TournamentError("One of these teams isn't in this tournament — reload and try again")
    if at > 0:
        early = [names[i] for i in ids if i not in stages[at - 1]["team_ids"]]
        if early:
            raise TournamentError(f"Not in {stages[at - 1]['name']}: {', '.join(early)}")
    if at + 1 < len(stages):
        stuck = [names[i] for i in stages[at + 1]["team_ids"] if i not in ids and i in names]
        if stuck:
            raise TournamentError(f"Take these out of {stages[at + 1]['name']} first: {', '.join(stuck)}")
    playing = {str(f[k]) for f in mongo.db.tournament_fixtures.find({"tournament_id": t["_id"], "stage_key": key})
               for k in ("team1_id", "team2_id")}
    booked = [names[i] for i in stages[at]["team_ids"] if i not in ids and i in playing and i in names]
    if booked:
        raise TournamentError(f"Already in a {stages[at]['name']} match: {', '.join(booked)}. Remove the match first.")
    before = stages[at]["team_ids"]
    stages[at]["team_ids"] = ids
    mongo.db.tournaments.update_one({"_id": t["_id"]}, {"$set": {"stages": stages}})
    _log("stage_teams", t["_id"], {"stage": stages[at]["name"], "teams": ids}, {"teams": before})
    return jsonify(_full(_tournament(tid)))
