"""Offline auctions: mark a match, paste the two teams, attendance, undo;
automatic player codes and passwords; who may see a live auction; jerseys."""
import pytest
from bson import ObjectId
from werkzeug.security import check_password_hash

from app import mongo
from app.services import team_paste
from app.utils.time_utils import utcnow

SAMPLE = """Team A :Nirup Ninjas
Jersey: Orange 🍊
1. Praveen Reddy
2. Shoyab
3. Bunny
4. Bablu
5. Mallesh
6. P Raju
7. Raghavendra
8. Jagath
9. Venkatesh
10. Gopi
11. Avinash
12. Bhaskar
Team B: Nanda Unbearable Squard
Jersey: Blue 💙
1. Sadanand
2. Ravi
3. Vasu
4. Srinu
5. Phani
6. Vinod
7. Shekhar sri
8. Dp
9. Murali krishna
10. Srikanth M
11. Ramprasad
12. Uday"""

NAMES_A = ["Praveen Reddy", "Shoyab", "Bunny", "Bablu", "Mallesh", "P Raju", "Raghavendra", "Jagath", "Venkatesh", "Gopi", "Avinash", "Bhaskar"]
NAMES_B = ["Sadanand", "Ravi", "Vasu", "Srinu", "Phani", "Vinod", "Shekhar sri", "Dp", "Murali krishna", "Srikanth M", "Ramprasad", "Uday"]


# ── parser ──────────────────────────────────────────────────────────────────

def test_parser_reads_the_sample():
    r = team_paste.parse_teams(SAMPLE)
    assert r["errors"] == [] and r["warnings"] == []
    a, b = r["teams"]
    assert (a["name"], a["jersey"], b["name"], b["jersey"]) == ("Nirup Ninjas", "Orange 🍊", "Nanda Unbearable Squard", "Blue 💙")
    assert [p["name"] for p in a["players"]] == NAMES_A
    assert [p["name"] for p in b["players"]] == NAMES_B


def test_parser_missing_jersey_uneven_teams_emojis_and_spacing():
    text = "\n\n🏏 *Saturday teams*\n*Team A:Royals*\n1.  Ravi   🔥\n2) Kiran (c)\n\n   3 - Mohan\nTeam B - Hawks\n1. Sunil\n"
    r = team_paste.parse_teams(text)
    assert r["errors"] == []
    a, b = r["teams"]
    assert (a["name"], a["jersey"], b["name"], b["jersey"]) == ("Royals", "", "Hawks", "")
    assert [p["name"] for p in a["players"]] == ["Ravi", "Kiran", "Mohan"] and [p["captain"] for p in a["players"]] == [False, True, False]
    assert [p["name"] for p in b["players"]] == ["Sunil"]
    assert r["warnings"] and "skipped" in r["warnings"][0]


def test_parser_reads_its_own_whatsapp_copy():
    text = "🏏 *BCC-CVote Auction Results*\n\n*Team A — ROYALS*\nJersey: Red\nCaptain: Ravi\n\n1. Kiran\n2. Mohan\n\n*Team B — HAWKS*\nCaptain: Sunil\n\n1. Asha"
    a, b = team_paste.parse_teams(text)["teams"]
    assert a["name"] == "ROYALS" and a["jersey"] == "Red" and [p["name"] for p in a["players"]] == ["Ravi", "Kiran", "Mohan"]
    assert a["players"][0]["captain"] is True and b["players"][0]["name"] == "Sunil"


def test_parser_duplicates_and_team_count():
    r = team_paste.parse_teams("Team A: X\n1. Ravi\n2. ravi \nTeam B: Y\n1. Kiran\n2. KIRAN")
    assert any(e.lower().startswith("ravi is listed twice (x)") for e in r["errors"])
    r = team_paste.parse_teams("Team A: X\n1. Ravi\nTeam B: Y\n1. Kiran\n2.  ravi")
    assert any("listed twice (both X and Y)" in e for e in r["errors"])
    assert team_paste.parse_teams("Team A: X\n1. Ravi")["errors"][0].startswith("Found 1 team")
    assert any("has no players" in e for e in team_paste.parse_teams("Team A: X\nTeam B: Y\n1. Ravi")["errors"])


def test_name_matching_rules():
    people = [{"id": "1", "name": "Ravi", "team_code": "RAVI"}, {"id": "2", "name": "Phanikumar", "team_code": "PHANI"},
              {"id": "3", "name": "Ram Prasad", "team_code": "RAMP"}, {"id": "4", "name": "Srinu", "team_code": "SRI1"},
              {"id": "5", "name": "Srinu", "team_code": "SRI2"}]
    assert team_paste.match_name("  RAVI ", people) == {"status": "matched", "user_id": "1", "candidates": [people[0]]}
    assert team_paste.match_name("Phani", people)["status"] == "possible"  # never linked without the admin choosing
    assert team_paste.match_name("Ramprasad", people)["candidates"][0]["id"] == "3"
    same = team_paste.match_name("srinu", people)
    assert same["status"] == "possible" and {c["id"] for c in same["candidates"]} == {"4", "5"}
    assert team_paste.match_name("Uday", people)["status"] == "new"


# ── helpers ─────────────────────────────────────────────────────────────────

@pytest.fixture()
def match(app, make_user, make_slot_and_window):
    """A scheduled fixture (Nirup Ninjas vs Nanda Unbeatable) with most of the
    sample's players already in the app."""
    slot_id, window_id = make_slot_and_window()
    tid = mongo.db.tournaments.insert_one({"name": "Cup", "status": "active", "groups": ["A"], "created_at": utcnow()}).inserted_id
    t1 = mongo.db.tournament_teams.insert_one({"tournament_id": tid, "name": "NIRUP NINJAS", "group": "A"}).inserted_id
    t2 = mongo.db.tournament_teams.insert_one({"tournament_id": tid, "name": "NANDA UNBEATABLE", "group": "A", "jersey": "Green"}).inserted_id
    mongo.db.tournament_fixtures.insert_one({"tournament_id": tid, "group": "A", "match_number": 1, "team1_id": t1, "team2_id": t2,
                                             "match_slot_id": slot_id})
    mongo.db.match_slots.update_one({"_id": ObjectId(slot_id)}, {"$set": {"team_a_id": str(t1), "team_b_id": str(t2),
                                    "team_a_name": "NIRUP NINJAS", "team_b_name": "NANDA UNBEATABLE"}})
    users = {}
    exact = [n for n in NAMES_A + NAMES_B if n not in ("Phani", "Ramprasad", "Uday", "Dp", "Shekhar sri")]
    for i, n in enumerate(exact):
        users[n] = make_user("player", f"P{i:02d}", "pw", name=n, is_player=True)
    users["Phanikumar"] = make_user("captain", "PHANK", "pw", name="Phanikumar")
    users["Ram Prasad"] = make_user("player", "RAMPR", "pw", name="Ram Prasad", is_player=True)
    users["Shekar Sri"] = make_user("player", "SHEKS", "pw", name="Shekar Sri", is_player=True)
    return {"slot": slot_id, "window": window_id, "t1": str(t1), "t2": str(t2), "users": users}


def _url(m, tail=""):
    return f"/api/admin/match/{m['slot']}/offline{tail}"


def _resolve(preview, choices=None):
    """Turn a preview into the save body: matched → that person; possible →
    choices[name] (a user id, or "new"); new → create."""
    choices = choices or {}
    teams = []
    for t in preview["teams"]:
        players = []
        for p in t["players"]:
            pick = choices.get(p["name"])
            if p["status"] == "matched" and not pick:
                players.append({"name": p["name"], "user_id": p["user_id"], "captain": p["captain"]})
            elif pick and pick != "new":
                players.append({"name": p["name"], "user_id": pick, "captain": p["captain"]})
            else:
                players.append({"name": p["name"], "create": True, "captain": p["captain"]})
        teams.append({"name": t["name"], "jersey": t["jersey"], "tournament_team_id": t["tournament_team_id"], "players": players})
    return {"teams": teams}


def _import(client, h, m, text=SAMPLE, choices=None):
    preview = client.post(_url(m, "/preview"), json={"text": text}, headers=h).get_json()
    assert preview["errors"] == []
    return preview, client.put(_url(m, "/teams"), json=_resolve(preview, choices), headers=h)


def _choices(m):
    u = m["users"]
    return {"Phani": str(u["Phanikumar"]["_id"]), "Ramprasad": str(u["Ram Prasad"]["_id"]),
            "Shekhar sri": str(u["Shekar Sri"]["_id"]), "Dp": "new"}


def _credits(m):
    return {c["user_id"]: c["present"] for c in mongo.db.attendance_credits.find({"window_id": m["window"]})}


# ── Feature 1: mark as done offline ─────────────────────────────────────────

def test_mark_offline_records_who_and_why_and_blocks_a_live_auction(client, admin_headers, match):
    r = client.post(_url(match), headers=admin_headers)
    assert r.status_code == 200 and r.get_json()["offline"]["reason"] == "Auction done in offline"
    w = mongo.db.voting_windows.find_one({"_id": ObjectId(match["window"])})
    assert w["auction_mode"] == "offline" and w["offline_by_name"] and w["offline_at"]
    assert mongo.db.match_slots.find_one({"_id": ObjectId(match["slot"])})  # still in history
    fx = client.get("/api/tournament/fixtures", headers=admin_headers).get_json()
    fx = fx["fixtures"] if isinstance(fx, dict) else fx
    assert any(f.get("auction_offline") for f in fx)
    capa, capb = match["users"]["Praveen Reddy"], match["users"]["Sadanand"]
    res = client.post("/api/admin/auction", json={"slot_id": match["slot"], "captain_a_id": str(capa["_id"]),
                                                  "captain_b_id": str(capb["_id"])}, headers=admin_headers)
    assert res.status_code == 409 and "offline" in res.get_json()["error"]


def test_cannot_mark_offline_when_a_live_auction_exists(client, admin_headers, make_auction_setup):
    setup = make_auction_setup([("power", None, None)] * 20)
    client.post("/api/admin/auction", json={"slot_id": setup["slot_id"], "captain_a_id": str(setup["captain_a"]["_id"]),
                                            "captain_b_id": str(setup["captain_b"]["_id"])}, headers=admin_headers)
    r = client.post(f"/api/admin/match/{setup['slot_id']}/offline", headers=admin_headers)
    assert r.status_code == 409 and "live auction" in r.get_json()["error"]
    mongo.db.auctions.update_many({}, {"$set": {"status": "completed"}})
    r = client.post(f"/api/admin/match/{setup['slot_id']}/offline", headers=admin_headers)
    assert r.status_code == 409 and "completed" in r.get_json()["error"]


def test_teams_need_the_offline_mark_first(client, admin_headers, match):
    preview = client.post(_url(match, "/preview"), json={"text": SAMPLE}, headers=admin_headers).get_json()
    r = client.put(_url(match, "/teams"), json=_resolve(preview, _choices(match)), headers=admin_headers)
    assert r.status_code == 409


# ── Feature 2 + 4: paste, preview, save ─────────────────────────────────────

def test_preview_marks_matched_possible_and_new(client, admin_headers, match):
    client.post(_url(match), headers=admin_headers)
    p = client.post(_url(match, "/preview"), json={"text": SAMPLE}, headers=admin_headers).get_json()
    status = {pl["name"]: pl["status"] for t in p["teams"] for pl in t["players"]}
    assert status["Praveen Reddy"] == "matched" and status["Srikanth M"] == "matched"
    assert status["Phani"] == status["Ramprasad"] == status["Shekhar sri"] == "possible"
    assert status["Uday"] == "new"
    assert p["counts"] == {"matched": 19, "possible": 3, "new": 2}
    # pasted names are paired with the fixture's teams, even when spelt differently
    assert [t["tournament_team_id"] for t in p["teams"]] == [match["t1"], match["t2"]]


def test_save_creates_teams_players_and_marks_24_attended(client, admin_headers, match):
    client.post(_url(match), headers=admin_headers)
    before_users = mongo.db.users.count_documents({})
    _, r = _import(client, admin_headers, match, choices=_choices(match))
    body = r.get_json()
    assert r.status_code == 200, body
    assert body["attended"] == 24 and len(body["teams"]) == 2 and [len(t["players"]) for t in body["teams"]] == [12, 12]
    assert sorted(n["name"] for n in body["new_players"]) == ["Dp", "Uday"]
    assert all(len(n["password"]) == 8 and n["team_code"] for n in body["new_players"])
    assert mongo.db.users.count_documents({}) == before_users + 2
    creds = _credits(match)
    assert len(creds) == 24 and all(creds.values())
    phani = mongo.db.users.find_one({"_id": match["users"]["Phanikumar"]["_id"]})
    assert phani["matches_present"] == 1 and phani["total_matches"] == 1
    # jerseys: saved on the match and on the linked tournament teams
    assert mongo.db.tournament_teams.find_one({"_id": ObjectId(match["t1"])})["jersey"] == "Orange 🍊"
    assert mongo.db.tournament_teams.find_one({"_id": ObjectId(match["t2"])})["jersey"] == "Blue 💙"
    # never stored or logged in plain text
    new = mongo.db.users.find_one({"name": "Uday"})
    pw = next(n["password"] for n in body["new_players"] if n["name"] == "Uday")
    assert check_password_hash(new["password_hash"], pw) and pw not in str(new)
    assert pw not in str(list(mongo.db.audit_logs.find({})))
    # This week counts the auction as done
    m = next(x for x in client.get("/api/admin/overview", headers=admin_headers).get_json()["matches"] if x["slot_id"] == match["slot"])
    assert m["offline"]["teams_saved"] is True and m["attendance_saved"] is True


def test_saving_the_same_list_again_changes_nothing(client, admin_headers, match):
    client.post(_url(match), headers=admin_headers)
    _import(client, admin_headers, match, choices=_choices(match))
    users, credits = mongo.db.users.count_documents({}), _credits(match)
    uday = mongo.db.users.find_one({"name": "Uday"})
    choices = {**_choices(match), "Dp": str(mongo.db.users.find_one({"name": "Dp"})["_id"])}
    # the second time, Uday is an exact match and Dp is chosen, so nobody new
    preview, r = _import(client, admin_headers, match, choices=choices)
    assert r.status_code == 200 and r.get_json()["updated"] is True and r.get_json()["new_players"] == []
    assert mongo.db.users.count_documents({}) == users and _credits(match) == credits
    assert mongo.db.match_teams.count_documents({}) == 1
    assert mongo.db.users.find_one({"_id": uday["_id"]})["matches_present"] == 1


def test_correcting_the_teams_updates_attendance(client, admin_headers, match, make_user):
    client.post(_url(match), headers=admin_headers)
    _import(client, admin_headers, match, choices=_choices(match))
    late = make_user("player", "LATE1", "pw", name="Late Comer", is_player=True)
    text = SAMPLE.replace("12. Bhaskar", "12. Late Comer")
    choices = {**_choices(match), "Dp": str(mongo.db.users.find_one({"name": "Dp"})["_id"])}
    _, r = _import(client, admin_headers, match, text=text, choices=choices)
    assert r.status_code == 200
    creds = _credits(match)
    bhaskar = match["users"]["Bhaskar"]
    assert str(bhaskar["_id"]) not in creds and creds[str(late["_id"])] is True and len(creds) == 24
    assert mongo.db.users.find_one({"_id": bhaskar["_id"]}).get("total_matches", 0) == 0


def test_same_player_twice_is_refused(client, admin_headers, match):
    client.post(_url(match), headers=admin_headers)
    text = SAMPLE.replace("12. Uday", "12. Bunny")
    p = client.post(_url(match, "/preview"), json={"text": text}, headers=admin_headers).get_json()
    assert any("Bunny is listed twice" in e for e in p["errors"])
    body = _resolve(client.post(_url(match, "/preview"), json={"text": SAMPLE}, headers=admin_headers).get_json(), _choices(match))
    body["teams"][1]["players"][1]["user_id"] = str(match["users"]["Bunny"]["_id"])  # "Ravi" → Bunny (already in team A)
    r = client.put(_url(match, "/teams"), json=body, headers=admin_headers)
    assert r.status_code == 400 and "listed twice" in r.get_json()["error"]
    assert mongo.db.match_teams.count_documents({}) == 0


def test_a_failure_part_way_saves_nothing(client, admin_headers, match, monkeypatch):
    client.post(_url(match), headers=admin_headers)
    users_before = mongo.db.users.count_documents({})
    import app.routes.offline as offline
    real, calls = offline._set_credit, {"n": 0}

    def flaky(tx, key, present, admin_id, now):
        calls["n"] += 1
        if calls["n"] == 10:
            raise RuntimeError("database fell over")
        return real(tx, key, present, admin_id, now)
    monkeypatch.setattr(offline, "_set_credit", flaky)
    preview = client.post(_url(match, "/preview"), json={"text": SAMPLE}, headers=admin_headers).get_json()
    with pytest.raises(RuntimeError):
        client.put(_url(match, "/teams"), json=_resolve(preview, _choices(match)), headers=admin_headers)
    assert mongo.db.users.count_documents({}) == users_before  # no new players
    assert mongo.db.attendance_credits.count_documents({}) == 0
    assert mongo.db.match_teams.count_documents({}) == 0
    assert all(not u.get("total_matches") for u in mongo.db.users.find({}))
    assert "jersey" not in mongo.db.tournament_teams.find_one({"_id": ObjectId(match["t1"])})
    assert not mongo.db.voting_windows.find_one({"_id": ObjectId(match["window"])}).get("offline_teams_saved_at")


# ── undo ────────────────────────────────────────────────────────────────────

def test_undo_reverses_teams_and_attendance_but_keeps_new_players(client, admin_headers, match):
    # someone already marked on the Attendance page keeps that record after undo
    pre = match["users"]["Vasu"]
    mongo.db.attendance_credits.insert_one({"slot_id": match["slot"], "window_id": match["window"], "user_id": str(pre["_id"]), "present": False})
    mongo.db.users.update_one({"_id": pre["_id"]}, {"$set": {"matches_present": 0, "total_matches": 1}})
    client.post(_url(match), headers=admin_headers)
    _import(client, admin_headers, match, choices=_choices(match))
    assert mongo.db.users.find_one({"_id": pre["_id"]})["matches_present"] == 1

    r = client.delete(_url(match), headers=admin_headers)
    assert r.status_code == 200 and r.get_json()["offline"] is None
    assert mongo.db.match_teams.count_documents({}) == 0
    assert _credits(match) == {str(pre["_id"]): False}
    v = mongo.db.users.find_one({"_id": pre["_id"]})
    assert (v["matches_present"], v["total_matches"]) == (0, 1)
    assert mongo.db.users.find_one({"name": "Uday"})  # accounts made by the import stay
    assert all(not u.get("total_matches") for u in mongo.db.users.find({"name": {"$in": ["Uday", "Dp", "Bunny"]}}))
    assert "jersey" not in mongo.db.tournament_teams.find_one({"_id": ObjectId(match["t1"])})
    assert mongo.db.tournament_teams.find_one({"_id": ObjectId(match["t2"])})["jersey"] == "Green"
    w = mongo.db.voting_windows.find_one({"_id": ObjectId(match["window"])})
    assert "auction_mode" not in w and "attendance_saved_at" not in w
    # and a live auction is possible again
    assert client.post(_url(match), headers=admin_headers).status_code == 200


# ── final teams for everyone ────────────────────────────────────────────────

def test_final_teams_only_once_saved(client, admin_headers, auth_header, match):
    fan = auth_header(match["users"]["Gopi"])
    assert client.get(f"/api/matches/{match['slot']}/teams", headers=fan).status_code == 404
    client.post(_url(match), headers=admin_headers)
    assert client.get(f"/api/matches/{match['slot']}/teams", headers=fan).status_code == 404
    _import(client, admin_headers, match, choices=_choices(match))
    r = client.get(f"/api/matches/{match['slot']}/teams", headers=fan).get_json()
    assert r["source"] == "offline" and [t["jersey"] for t in r["teams"]] == ["Orange 🍊", "Blue 💙"]


# ── Feature 3: codes and passwords ──────────────────────────────────────────

def test_new_player_gets_a_unique_code_and_a_random_password(client, admin_headers, make_user):
    make_user("player", "MAHES", "pw", name="Someone Else")
    one = client.post("/api/admin/players", json={"name": "Mahesh Kumar"}, headers=admin_headers).get_json()
    two = client.post("/api/admin/players", json={"name": "Mahesh R"}, headers=admin_headers).get_json()
    assert (one["team_code"], two["team_code"]) == ("MAHES2", "MAHES3")
    assert one["password"] != two["password"] and len(one["password"]) == 8
    login = client.post("/api/auth/login", json={"team_code": "MAHES2", "password": one["password"]})
    assert login.status_code == 200
    stored = mongo.db.users.find_one({"team_code": "MAHES2"})
    assert one["password"] not in str(stored)


def test_reset_password_gives_a_new_one(client, admin_headers):
    made = client.post("/api/admin/players", json={"name": "Kiran"}, headers=admin_headers).get_json()
    pid = made["player"]["id"]
    r = client.post(f"/api/admin/players/{pid}/reset-password", headers=admin_headers).get_json()
    assert r["team_code"] == made["team_code"] and r["password"] != made["password"]
    assert client.post("/api/auth/login", json={"team_code": made["team_code"], "password": made["password"]}).status_code == 401
    assert client.post("/api/auth/login", json={"team_code": made["team_code"], "password": r["password"]}).status_code == 200
    assert r["password"] not in str(list(mongo.db.audit_logs.find({}))) + str(list(mongo.db.password_resets.find({})))


# ── Feature 5: who sees the live auction ────────────────────────────────────

def _live(client, admin_headers, setup):
    res = client.post("/api/admin/auction", json={"slot_id": setup["slot_id"], "captain_a_id": str(setup["captain_a"]["_id"]),
                                                  "captain_b_id": str(setup["captain_b"]["_id"])}, headers=admin_headers)
    aid = res.get_json()["auction_id"]
    client.post(f"/api/admin/auction/{aid}/start", headers=admin_headers)
    return aid


def test_live_auction_permissions(client, admin_headers, auth_header, make_user, make_auction_setup):
    setup = make_auction_setup([("power", None, None)] * 20)
    aid = _live(client, admin_headers, setup)
    other_admin = make_user("captain", "OADM", "pw", name="Other Admin", is_admin=True)
    blocked_admin = make_user("captain", "BADM", "pw", name="Blocked Admin", is_admin=True)
    assert client.put(f"/api/admin/admins/{blocked_admin['_id']}/auctions", json={"can_run_auctions": False},
                      headers=admin_headers).status_code == 200
    other_captain = make_user("captain", "OCAP", "pw", name="Other Captain")
    player = make_user("player", "PLYR1", "pw", name="Plain Player")
    cases = {
        "auction admin": (admin_headers, 200), "other admin (allowed by default)": (auth_header(other_admin), 200),
        "admin switched off": (auth_header(blocked_admin), 403), "bidding captain": (auth_header(setup["captain_a"]), 200),
        "other captain": (auth_header(other_captain), 403), "player": (auth_header(player), 403),
    }
    for who, (h, code) in cases.items():
        assert client.get(f"/api/auction/{aid}", headers=h).status_code == code, who
        assert client.get(f"/api/auction/{aid}/stream", headers=h).status_code in ((200,) if code == 200 else (403,)), who
        listed = [a["id"] for a in client.get("/api/auction/live", headers=h).get_json()["auctions"]]
        assert (aid in listed) == (code == 200), who
    blocked = auth_header(blocked_admin)
    assert client.post(f"/api/admin/auction/{aid}/pause", headers=blocked).status_code == 403
    assert client.post(f"/api/admin/auction/{aid}/proxy-bid", json={"captain_id": str(setup["captain_a"]["_id"]), "amount": 9},
                       headers=blocked).status_code == 403
    assert client.get("/api/auth/me", headers=blocked).get_json()["can_run_auctions"] is False
    # the main organiser login can't be switched off; non-admins can't switch anyone
    main = mongo.db.users.find_one({"team_code": "ADMIN"})
    assert client.put(f"/api/admin/admins/{main['_id']}/auctions", json={"can_run_auctions": False}, headers=admin_headers).status_code == 400
    assert client.put(f"/api/admin/admins/{other_admin['_id']}/auctions", json={"can_run_auctions": False},
                      headers=auth_header(player)).status_code == 403


def test_offline_endpoints_are_admin_only(client, auth_header, make_user, match):
    for user in (make_user("captain", "CAPX", "pw"), make_user("player", "PLX", "pw")):
        h = auth_header(user)
        assert client.post(_url(match), headers=h).status_code == 403
        assert client.post(_url(match, "/preview"), json={"text": SAMPLE}, headers=h).status_code == 403
        assert client.put(_url(match, "/teams"), json={"teams": []}, headers=h).status_code == 403
        assert client.delete(_url(match), headers=h).status_code == 403


# ── Feature 6: jersey in the copied teams ───────────────────────────────────

def test_auction_payload_carries_each_teams_jersey(client, admin_headers, make_auction_setup):
    setup = make_auction_setup([("power", None, None)] * 20)
    tid = mongo.db.tournaments.insert_one({"name": "Cup", "status": "active", "groups": ["A"], "created_at": utcnow()}).inserted_id
    mongo.db.tournament_teams.insert_one({"tournament_id": tid, "name": "ROYALS", "group": "A", "captain_id": str(setup["captain_a"]["_id"]),
                                          "jersey": "Orange 🍊"})
    aid = _live(client, admin_headers, setup)
    state = client.get(f"/api/auction/{aid}", headers=admin_headers).get_json()
    assert state["captain_a"]["jersey"] == "Orange 🍊" and state["captain_b"]["jersey"] == ""
    team = mongo.db.tournament_teams.find_one({"name": "ROYALS"})
    r = client.put(f"/api/admin/tournament/teams/{team['_id']}", json={"jersey": "Blue 💙"}, headers=admin_headers)
    assert r.status_code == 200 and r.get_json()["team"]["jersey"] == "Blue 💙"


def test_after_saving_the_teams_the_match_can_be_closed(client, admin_headers, match):
    """Offline auction → teams pasted (attendance) → close the match with its
    result, from the same screen. The fixture's date is today in the fixture
    above; close only needs the date to have come."""
    client.post(_url(match), headers=admin_headers)
    _, r = _import(client, admin_headers, match, choices=_choices(match))
    fx = r.get_json()["fixture"]
    assert fx["team1_name"] == "NIRUP NINJAS" and fx["result"] is None
    from app.utils.time_utils import now_ist
    mongo.db.tournament_fixtures.update_one({"_id": ObjectId(fx["id"])}, {"$set": {"date": now_ist().date().isoformat()}})
    res = client.post(f"/api/admin/tournament/fixtures/{fx['id']}/close", json={"outcome": "team1", "note": "by 12 runs"}, headers=admin_headers)
    assert res.status_code == 200, res.get_json()
    state = client.get(_url(match), headers=admin_headers).get_json()
    assert state["fixture"]["result"] and state["offline"] and len(_credits(match)) == 24  # closing keeps teams and attendance

