"""Drafts, one ongoing tournament, master teams, groups, knockout stages, clone."""
from collections import Counter
from datetime import timedelta

import pytest
from bson import ObjectId
from pymongo.errors import DuplicateKeyError

from app import mongo
from app.indexes import ensure_indexes
from app.utils.time_utils import now_ist


@pytest.fixture(autouse=True)
def real_indexes(app):
    """These features rely on unique indexes, so test with them as in prod."""
    ensure_indexes(mongo.db)
    yield
    for name in mongo.db.list_collection_names():
        mongo.db[name].drop_indexes()  # other tests insert partial documents


@pytest.fixture()
def call(client, admin_headers):
    def _call(method, path, body=None, expect=None, headers=None):
        r = getattr(client, method)("/api" + path, headers=headers or admin_headers, json=body)
        assert expect is None or r.status_code == expect, (r.status_code, r.get_json())
        return r.get_json()
    return _call


@pytest.fixture()
def draft(call):
    def _make(name="Winter Cup", teams=(), **extra):
        t = call("post", "/admin/tournaments/draft", {"name": name, **extra}, 201)["tournament"]
        for x in teams:
            call("post", f"/admin/tournaments/{t['id']}/teams", {"name": x}, 201)
        return t["id"]
    return _make


def teams_of(call, tid):
    return call("get", f"/tournaments/{tid}")["teams"]


def ids_of(call, tid):
    return {t["name"]: t["id"] for t in teams_of(call, tid)}


def start(call, tid, expect=200, **extra):
    return call("put", f"/admin/tournaments/{tid}/status", {"status": "ongoing", **extra}, expect)


# ── life of a tournament ──

def test_draft_changes_nothing_until_started_and_only_one_is_ongoing(call, draft):
    current = call("get", "/tournaments")["current_id"]
    tid = draft(teams=["Hawks", "Royals"], season="2027", start_date="2027-01-02", end_date="2027-02-01", groups=["a", "b"])
    assert call("get", "/tournaments")["current_id"] == current
    body = start(call, tid, 409)
    assert body["ongoing"]["id"] == current  # warned, nothing changed
    assert call("get", "/tournaments")["current_id"] == current
    start(call, tid, finish_current=True)
    listing = call("get", "/tournaments")
    assert listing["current_id"] == tid and Counter(t["status"] for t in listing["tournaments"]) == {"active": 1, "finished": 1}
    with pytest.raises(DuplicateKeyError):  # the database itself refuses a second one
        mongo.db.tournaments.insert_one({"name": "Sneaky", "status": "active"})


def test_details_are_validated(call, draft):
    for bad in ({}, {"name": "  "}, {"name": "X", "start_date": "soon"}, {"name": "X", "start_date": "2027-02-02", "end_date": "2027-01-01"},
                {"name": "X", "format": "chess"}, {"name": "X", "groups": []}, {"name": "X" * 61}):
        call("post", "/admin/tournaments/draft", bad, 400)
    draft("Cup")
    call("post", "/admin/tournaments/draft", {"name": "Cup"}, 400)
    start(call, draft("Empty"), 400, finish_current=True)  # needs two teams


def test_completed_is_read_only_everywhere_but_viewable(call, draft):
    call("get", "/tournaments")
    tid = draft(teams=["Hawks", "Royals"])
    start(call, tid, finish_current=True)
    ids = ids_of(call, tid)
    call("put", f"/admin/tournaments/{tid}/status", {"status": "completed"}, 200)
    base = f"/admin/tournaments/{tid}"
    for method, path, body in (
            ("put", base + "/details", {"name": "New"}), ("put", base, {"name": "New"}), ("post", base + "/teams", {"name": "Z"}),
            ("post", base + "/teams/bulk", {"team_ids": ["f" * 24]}), ("post", base + "/groups/auto", {"count": 2}),
            ("post", base + "/groups/assign", {"assignments": {ids["Hawks"]: "A"}}), ("put", base + "/stages/s1/teams", {"team_ids": []}),
            ("put", f"/admin/tournament/teams/{ids['Hawks']}", {"name": "Q"}), ("delete", f"/admin/tournament/teams/{ids['Hawks']}", None),
            ("post", "/admin/tournament/teams", {"name": "Z", "group": "A"}),
            ("post", "/admin/tournament/fixtures", {"group": "A", "team1_id": ids["Hawks"], "team2_id": ids["Royals"]})):
        call(method, path, body, 409)
    assert len(teams_of(call, tid)) == 2
    assert call("put", base + "/archive", {"archived": True}, 200)["tournament"]["archived"] is True
    start(call, tid)  # a mistaken "completed" can be undone
    assert call("get", f"/tournaments/{tid}")["tournament"]["archived"] is False


def test_only_drafts_can_be_deleted_and_players_cannot_manage(call, draft, auth_header, make_user):
    current = call("get", "/tournaments")["current_id"]
    call("delete", f"/admin/tournaments/{current}", None, 400)
    tid = draft(teams=["Hawks"])
    player = auth_header(make_user("player", "P1", "pw"))
    for m, p, b in (("post", "/admin/tournaments/draft", {"name": "X"}), ("delete", f"/admin/tournaments/{tid}", None),
                    ("post", f"/admin/tournaments/{tid}/teams", {"name": "X"}), ("get", "/admin/teams", None)):
        call(m, p, b, 403, headers=player)
    call("get", f"/tournaments/{tid}", None, 404, headers=player)
    assert tid not in [t["id"] for t in call("get", "/tournaments", headers=player)["tournaments"]]
    call("delete", f"/admin/tournaments/{tid}", None, 200)
    assert mongo.db.tournament_teams.count_documents({}) == 0


# ── teams ──

def test_master_teams_are_linked_from_old_data_without_losing_anything(call):
    mongo.db.tournament_teams.insert_many([{"name": "Old  Team", "group": "A", "captain_id": "x"}, {"name": "Other", "group": "B"}])
    call("get", "/tournament/teams")
    assert [t["name"] for t in call("get", "/admin/teams")["teams"]] == ["Old Team", "Other"]
    assert len(call("get", "/admin/teams")["teams"]) == 2  # running again adds nothing
    old = mongo.db.tournament_teams.find_one({"name": "Old  Team"})
    assert old["group"] == "A" and old["captain_id"] == "x" and old["team_id"]


def test_bulk_add_is_all_or_nothing_and_reuses_teams(call, draft):
    a = draft("A", ["Hawks", "Royals", "Lions"])
    b = draft("B", ["hawks"])  # same team, different spelling
    master = {t["name"]: t["id"] for t in call("get", "/admin/teams")["teams"]}
    assert set(master) == {"Hawks", "Royals", "Lions"}
    call("post", f"/admin/tournaments/{b}/teams/bulk", {"team_ids": list(master.values())}, 409)
    assert len(teams_of(call, b)) == 1
    call("post", f"/admin/tournaments/{b}/teams/bulk", {"team_ids": [master["Royals"], master["Lions"]]}, 201)
    assert len(teams_of(call, b)) == 3 and len(teams_of(call, a)) == 3
    for bad in ([], ["nope"], ["f" * 24], "x"):
        call("post", f"/admin/tournaments/{b}/teams/bulk", {"team_ids": bad}, 400)


def test_captain_rules_and_a_draft_leaves_profiles_alone(call, draft, make_user):
    cap = make_user("captain", "CAP", "pw", team_name="OLD XI")
    vice = make_user("player", "VICE", "pw")
    call("get", "/tournaments")
    tid = draft(teams=["Royals"])
    add = lambda **b: call("post", f"/admin/tournaments/{tid}/teams", b, b.pop("expect"))
    add(name="Hawks", captain_id=str(vice["_id"]), expect=400)  # a player isn't a captain yet
    add(name="Hawks", captain_id=str(cap["_id"]), vice_captain_id=str(cap["_id"]), expect=400)
    add(name="Hawks", captain_id=str(cap["_id"]), vice_captain_id=str(vice["_id"]), expect=201)
    add(name="Lions", captain_id=str(cap["_id"]), expect=400)  # one team per tournament
    add(name="HAWKS", expect=409)
    hawks = next(t for t in teams_of(call, tid) if t["name"] == "Hawks")
    assert hawks["captain_name"] and hawks["vice_captain_name"]
    team_name = lambda: mongo.db.users.find_one({"_id": cap["_id"]})["team_name"]
    assert team_name() == "OLD XI"
    start(call, tid, finish_current=True)
    assert team_name() == "HAWKS"


# ── groups ──

@pytest.mark.parametrize("teams,groups", [(8, 2), (9, 4), (7, 3), (3, 3), (5, 1)])
def test_auto_distribution_is_even(call, draft, teams, groups):
    tid = draft(teams=[f"Team {i}" for i in range(teams)])
    body = call("post", f"/admin/tournaments/{tid}/groups/auto", {"count": groups}, 200)
    sizes = Counter(t["group"] for t in body["teams"])
    assert len(sizes) == groups and max(sizes.values()) - min(sizes.values()) <= 1 and sum(sizes.values()) == teams
    for bad in (0, 27, "2", True, teams + 1):
        call("post", f"/admin/tournaments/{tid}/groups/auto", {"count": bad}, 400)


def test_assign_rename_and_remove_groups(call, draft):
    tid = draft(teams=["Hawks", "Royals", "Lions"], groups=["A", "B"])
    ids, base = ids_of(call, tid), f"/admin/tournaments/{tid}"
    call("post", base + "/groups/assign", {"assignments": {ids["Hawks"]: "A", ids["Royals"]: "A", ids["Lions"]: "B"}}, 200)
    call("post", base + "/groups/assign", {"assignments": {ids["Hawks"]: "B", ids["Royals"]: "Z"}}, 400)
    assert {t["name"]: t["group"] for t in teams_of(call, tid)} == {"Hawks": "A", "Royals": "A", "Lions": "B"}  # nothing half-done
    call("put", base + "/details", {"groups": ["A"]}, 400)  # B still has Lions
    call("put", base + "/groups/rename", {"from": "B", "to": "A"}, 400)
    call("put", base + "/groups/rename", {"from": "B", "to": "North"}, 200)
    assert {t["name"]: t["group"] for t in teams_of(call, tid)}["Lions"] == "NORTH"
    call("post", base + "/groups/assign", {"assignments": {ids["Lions"]: None}}, 200)
    call("put", base + "/details", {"groups": ["A"]}, 200)


# ── knockout ──

@pytest.fixture()
def knockout(call, draft):
    call("get", "/tournaments")
    tid = draft(teams=[f"T{i}" for i in range(1, 9)], groups=["A", "B"])
    call("post", f"/admin/tournaments/{tid}/groups/auto", {"count": 2}, 200)
    start(call, tid, finish_current=True)
    return tid, ids_of(call, tid)


def stage(call, tid, key, team_ids, expect=200):
    return call("put", f"/admin/tournaments/{tid}/stages/{key}/teams", {"team_ids": team_ids}, expect)


def test_quarter_semi_final_path(call, knockout):
    tid, ids = knockout
    assert [s["name"] for s in call("get", f"/tournaments/{tid}")["tournament"]["stages"]] == ["Quarter-final", "Semi-final", "Final"]
    everyone = list(ids.values())
    assert "Not in Quarter-final" in stage(call, tid, "s2", everyone[:2], 400)["error"]
    stage(call, tid, "s1", everyone)
    stage(call, tid, "s2", everyone[:4])
    stage(call, tid, "s3", everyone[:2])
    assert "Take these out of Semi-final" in stage(call, tid, "s1", everyone[1:], 400)["error"]
    stage(call, tid, "s1", ["f" * 24], 400)
    stage(call, tid, "nope", [], 404)
    call("delete", f"/admin/tournament/teams/{everyone[0]}", None, 400)  # it reached a stage


def test_a_knockout_match_goes_all_the_way_to_an_auction(call, knockout, client, admin_headers, make_user):
    tid, ids = knockout
    a, b = make_user("captain", "CA", "pw"), make_user("captain", "CB", "pw")
    for name, cap in (("T1", a), ("T2", b)):
        call("put", f"/admin/tournament/teams/{ids[name]}", {"captain_id": str(cap["_id"])}, 200)
    stage(call, tid, "s1", list(ids.values()))
    match = {"stage_key": "s2", "team1_id": ids["T1"], "team2_id": ids["T2"],
             "date": (now_ist().date() + timedelta(days=3)).isoformat(), "time": "06:15", "end_time": "10:00"}
    call("post", "/admin/tournament/fixtures", match, 400)  # not in the semi-final yet
    stage(call, tid, "s2", [ids["T1"], ids["T2"]])
    fx = call("post", "/admin/tournament/fixtures", match, 201)["fixture"]
    assert fx["group"] == "Semi-final" and fx["match_number"] == 1 and fx["stage_key"] == "s2"
    call("post", "/admin/tournament/fixtures", {**match, "stage_key": "zzz"}, 400)
    assert "Already in a Semi-final match" in stage(call, tid, "s2", [ids["T1"]], 400)["error"]

    slot = fx["match_slot_id"]
    men = [make_user("player", f"K{i}", "pw", auction_category="power") for i in range(20)]
    call("put", f"/admin/match/{slot}/playing", {"changes": [{"user_id": str(m["_id"]), "availability": "available"} for m in men]}, 200)
    overview = next(m for m in call("get", "/admin/overview")["matches"] if m["slot_id"] == slot)
    assert overview["group"] == "Semi-final" and {c["id"] for c in overview["captains"]} == {str(a["_id"]), str(b["_id"])}
    call("post", "/admin/auction", {"slot_id": slot, "captain_a_id": str(a["_id"]), "captain_b_id": str(b["_id"])}, 201)
    assert call("get", "/tournament/fixtures")["fixtures"][0]["auction_status"] == "pending"


def test_stage_names_can_change_and_matches_follow(call, knockout):
    tid, ids = knockout
    stage(call, tid, "s1", list(ids.values())[:2])
    two = list(ids.values())[:2]
    fx = call("post", "/admin/tournament/fixtures", {"stage_key": "s1", "team1_id": two[0], "team2_id": two[1],
              "date": (now_ist().date() + timedelta(days=3)).isoformat()}, 201)["fixture"]
    put = lambda stages, expect: call("put", f"/admin/tournaments/{tid}/stages", {"stages": stages}, expect)
    put([{"key": "s1", "name": "SUPER 8"}, {"name": "Semi"}, {"key": "s3", "name": "Final"}], 200)
    got = call("get", f"/tournaments/{tid}")["tournament"]["stages"]
    assert [s["name"] for s in got] == ["Super 8", "Semi", "Final"] and len({s["key"] for s in got}) == 3 and len(got[0]["team_ids"]) == 2
    assert call("get", "/tournament/fixtures")["fixtures"][0]["group"] == "Super 8"
    assert mongo.db.match_slots.find_one({"_id": ObjectId(fx["match_slot_id"])})["group"] == "Super 8"
    put([{"key": "s3", "name": "Final"}], 400)  # Super 8 has teams
    for bad in ([], [{"name": "8"}], [{"name": "Final"}, {"name": "final"}], [{"key": "zz", "name": "X"}], "x"):
        put(bad, 400)


# ── carry teams forward ──

def test_clone_all_qualified_and_selected(call, knockout, draft, make_user):
    tid, ids = knockout
    cap, gone = make_user("captain", "C1", "pw"), make_user("captain", "C2", "pw")
    call("put", f"/admin/tournament/teams/{ids['T1']}", {"captain_id": str(cap["_id"])}, 200)
    call("put", f"/admin/tournament/teams/{ids['T2']}", {"captain_id": str(gone["_id"])}, 200)
    mongo.db.users.update_one({"_id": gone["_id"]}, {"$set": {"is_active": False}})
    clone = lambda to, body, expect: call("post", f"/admin/tournaments/{to}/clone", {"source_tournament_id": tid, **body}, expect)

    new = draft("All", groups=["A", "B"])
    body = clone(new, {"mode": "all"}, 201)
    by = {t["name"]: t for t in body["teams"]}
    assert body["copied"] == 8 and by["T1"]["captain_id"] == str(cap["_id"]) and by["T2"]["captain_id"] is None
    assert {t["group"] for t in body["teams"]} == {"A", "B"}
    again = clone(new, {"mode": "all"}, 201)
    assert again["copied"] == 0 and again["skipped"] == 8 and len(again["teams"]) == 8

    qualified = draft("Qualified")
    clone(qualified, {"mode": "qualified"}, 400)  # nobody marked yet
    stage(call, tid, "s1", [ids["T1"], ids["T3"], ids["T4"]])
    stage(call, tid, "s2", [ids["T3"]])
    assert sorted(t["name"] for t in clone(qualified, {"mode": "qualified"}, 201)["teams"]) == ["T1", "T3", "T4"]
    semi = draft("Semi only")
    assert [t["name"] for t in clone(semi, {"mode": "qualified", "stage": "s2"}, 201)["teams"]] == ["T3"]

    picked = draft("Picked")
    assert [t["name"] for t in clone(picked, {"mode": "selected", "team_ids": [ids["T5"]]}, 201)["teams"]] == ["T5"]
    for bad in ({"mode": "selected", "team_ids": []}, {"mode": "selected", "team_ids": ["f" * 24]}, {"mode": "x"}):
        clone(picked, bad, 400)
    call("post", f"/admin/tournaments/{picked}/clone", {"source_tournament_id": picked, "mode": "all"}, 400)


# ── matches ──

def test_removing_an_unplayed_match_also_removes_its_vote_but_a_played_one_stays(call, knockout):
    tid, ids = knockout
    two = list(ids.values())[:2]
    new = lambda: call("post", "/admin/tournament/fixtures", {"group": "A", "team1_id": two[0], "team2_id": two[1],
                       "date": (now_ist().date() + timedelta(days=3)).isoformat()}, 201)["fixture"]
    slot_active = lambda f: mongo.db.match_slots.find_one({"_id": ObjectId(f["match_slot_id"])})["is_active"]
    unplayed, auctioned = new(), new()
    mongo.db.auctions.insert_one({"slot_id": auctioned["match_slot_id"], "status": "completed"})
    for f in (unplayed, auctioned):
        call("delete", f"/admin/tournament/fixtures/{f['id']}", None, 200)
    assert slot_active(unplayed) is False and slot_active(auctioned) is True


def test_renaming_a_team_keeps_the_master_list_in_step(call, draft):
    tid = draft(teams=["Hawks", "Royals"])
    ids = ids_of(call, tid)
    call("put", f"/admin/tournament/teams/{ids['Hawks']}", {"name": "Falcons"}, 200)
    assert [t["name"] for t in call("get", "/admin/teams")["teams"]] == ["Falcons", "Royals"]
    call("put", f"/admin/tournament/teams/{ids['Hawks']}", {"name": "royals"}, 400)
    call("put", f"/admin/tournament/teams/{ids['Royals']}", {"name": "ROYALS"}, 200)  # only the spelling


# ── who may touch an admin's login ──

def test_organizer_cannot_take_over_an_admin_account(call, client, make_user, auth_header, admin_user, admin_headers):
    org = auth_header(make_user("organizer", "ORG", "pw"))
    boss = make_user("captain", "BOSS", "pw", is_admin=True)
    voter_admin = make_user("admin", "ADM2", "pw", is_player=True)
    before = {u["_id"]: u["password_hash"] for u in (admin_user, boss, voter_admin)}
    for path in (f"/captains/{admin_user['_id']}", f"/captains/{boss['_id']}", f"/players/{voter_admin['_id']}", f"/players/{boss['_id']}"):
        call("put", "/admin" + path, {"password": "Hacked123!"}, 404 if "captains/" + str(admin_user["_id"]) in path else 403, headers=org)
    call("post", f"/admin/captains/{boss['_id']}/reset-password", None, 403, headers=org)
    for uid, h in before.items():
        assert mongo.db.users.find_one({"_id": uid})["password_hash"] == h
    # a full admin still can, and an organizer still manages ordinary people
    call("put", f"/admin/captains/{boss['_id']}", {"name": "Boss"}, 200)
    call("put", f"/admin/captains/{make_user('captain', 'ORD', 'pw')['_id']}", {"name": "Ordinary"}, 200, headers=org)


def test_add_more_groups_to_a_tournament_that_already_has_matches(call, knockout):
    tid, ids = knockout
    a = [t for t in teams_of(call, tid) if t["group"] == "A"]
    call("post", "/admin/tournament/fixtures", {"group": "A", "team1_id": a[0]["id"], "team2_id": a[1]["id"]}, 201)
    add = lambda name, expect: call("post", f"/admin/tournaments/{tid}/groups", {"name": name}, expect)
    assert add("c", 201)["tournament"]["groups"] == ["A", "B", "C"]
    assert add("North", 201)["group"] == "NORTH"
    for bad in ("C", "", "   ", "way too long a name", "A/B", None):
        add(bad, 400)
    call("post", f"/admin/tournaments/{tid}/groups/assign", {"assignments": {a[2]["id"]: "C"}}, 200)
    call("post", f"/admin/tournaments/{tid}/groups/assign", {"assignments": {a[0]["id"]: "C"}}, 400)  # has a match in A
    call("post", "/admin/tournament/teams", {"name": "Newcomers", "group": "NORTH"}, 201)
    call("put", f"/admin/tournaments/{tid}/status", {"status": "completed"}, 200)
    add("Z", 409)
