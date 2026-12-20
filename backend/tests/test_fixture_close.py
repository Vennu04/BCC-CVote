"""Match played: close it with its result (tournament.py close_fixture /
reopen_fixture). Unlike call-off, attendance, the auction and its teams stay."""
from datetime import timedelta

from bson import ObjectId

from app import mongo
from app.utils.time_utils import now_ist, utcnow


def _day(n):
    return (now_ist() + timedelta(days=n)).date().isoformat()


def _scheduled(client, admin_headers, days=0):
    ids = []
    for name in ("Alpha", "Bravo"):
        res = client.post("/api/admin/tournament/teams", json={"name": name, "group": "A"}, headers=admin_headers)
        ids.append(res.get_json()["team"]["id"])
    res = client.post("/api/admin/tournament/fixtures", json={
        "group": "A", "team1_id": ids[0], "team2_id": ids[1], "date": _day(days), "time": "23:00"}, headers=admin_headers)
    f = res.get_json()["fixture"]
    w = mongo.db.voting_windows.find_one({"slot_id": f["match_slot_id"], "is_active": True})
    return f, w


def _close(client, headers, fid, **body):
    return client.post(f"/api/admin/tournament/fixtures/{fid}/close", json=body, headers=headers)


def _listed(client, headers):
    return client.get("/api/tournament/fixtures", headers=headers).get_json()["fixtures"][0]


def test_close_after_the_auction_keeps_attendance_and_auction(client, admin_headers, make_user):
    f, w = _scheduled(client, admin_headers)
    wid = str(w["_id"])
    u = make_user("player", "P1", "pw", matches_present=4, total_matches=5)
    mongo.db.attendance_credits.insert_one({"slot_id": f["match_slot_id"], "window_id": wid,
                                            "user_id": str(u["_id"]), "present": True, "credited_at": utcnow()})
    aid = mongo.db.auctions.insert_one({"window_id": wid, "slot_id": f["match_slot_id"], "status": "completed",
                                        "created_at": utcnow()}).inserted_id

    res = _close(client, admin_headers, f["id"], outcome="team1", note="  by 20   runs ")
    assert res.status_code == 200, res.get_json()
    assert res.get_json()["result"] == "Alpha won · by 20 runs"

    listed = _listed(client, admin_headers)
    assert listed["result"] == "Alpha won · by 20 runs"
    assert listed["result_outcome"] == "team1" and listed["result_note"] == "by 20 runs"
    assert listed["date"] == f["date"] and listed["auction_id"] == str(aid)
    doc = mongo.db.tournament_fixtures.find_one({"_id": ObjectId(f["id"])})
    assert doc["result_winner_id"] == f["team1_id"] and doc["closed_by"]
    # nothing taken back
    assert mongo.db.attendance_credits.count_documents({"window_id": wid}) == 1
    assert mongo.db.users.find_one({"_id": u["_id"]})["matches_present"] == 4
    assert mongo.db.auctions.find_one({"_id": aid}).get("called_off") is None
    assert mongo.db.voting_windows.find_one({"_id": w["_id"]})["is_active"] is True
    # a closed match can't be called off
    res = client.post(f"/api/admin/tournament/fixtures/{f['id']}/call-off", json={"reason": "x"}, headers=admin_headers)
    assert res.status_code == 400


def test_tie_no_result_change_and_reopen(client, admin_headers):
    f, _ = _scheduled(client, admin_headers, days=-2)
    assert _close(client, admin_headers, f["id"], outcome="tie").get_json()["result"] == "Match tied"
    # closing again changes the result
    res = _close(client, admin_headers, f["id"], outcome="no_result", note="Rain")
    assert res.get_json()["result"] == "No result · Rain"
    assert _listed(client, admin_headers)["result"] == "No result · Rain"
    res = _close(client, admin_headers, f["id"], outcome="team2")
    assert res.get_json()["result"] == "Bravo won"

    res = client.post(f"/api/admin/tournament/fixtures/{f['id']}/reopen", headers=admin_headers)
    assert res.status_code == 200
    listed = _listed(client, admin_headers)
    assert listed["result"] is None and listed["result_outcome"] is None
    doc = mongo.db.tournament_fixtures.find_one({"_id": ObjectId(f["id"])})
    assert "result_winner_id" not in doc and "closed_at" not in doc
    # reopening an open match is refused
    assert client.post(f"/api/admin/tournament/fixtures/{f['id']}/reopen", headers=admin_headers).status_code == 400


def test_close_is_refused_when_it_makes_no_sense(client, admin_headers):
    f, w = _scheduled(client, admin_headers, days=3)
    assert _close(client, admin_headers, f["id"], outcome="team1").status_code == 400  # not played yet
    assert _close(client, admin_headers, f["id"], outcome="winner").status_code == 400  # bad outcome
    assert _close(client, admin_headers, f["id"]).status_code == 400
    assert _close(client, admin_headers, "nope", outcome="team1").status_code == 404

    mongo.db.tournament_fixtures.update_one({"_id": ObjectId(f["id"])}, {"$set": {"date": _day(0)}})
    mongo.db.auctions.insert_one({"window_id": str(w["_id"]), "slot_id": f["match_slot_id"], "status": "active",
                                  "created_at": utcnow()})
    assert _close(client, admin_headers, f["id"], outcome="team1").status_code == 409  # auction still running
    assert _close(client, admin_headers, f["id"], outcome="team1", note="x" * 101).status_code == 400

    mongo.db.tournament_fixtures.update_one({"_id": ObjectId(f["id"])}, {"$set": {"date": None}})
    assert _close(client, admin_headers, f["id"], outcome="team1").status_code == 400  # not scheduled


def test_players_cannot_close_or_reopen(client, admin_headers, make_user, auth_header):
    f, _ = _scheduled(client, admin_headers)
    headers = auth_header(make_user("player", "P9", "pw"))
    assert _close(client, headers, f["id"], outcome="team1").status_code == 403
    assert client.post(f"/api/admin/tournament/fixtures/{f['id']}/reopen", headers=headers).status_code == 403


def test_typed_result_replaces_the_picked_one(client, admin_headers):
    f, _ = _scheduled(client, admin_headers)
    _close(client, admin_headers, f["id"], outcome="team1")
    client.put(f"/api/admin/tournament/fixtures/{f['id']}", json={"result": "Bravo won by 2 wkts"}, headers=admin_headers)
    listed = _listed(client, admin_headers)
    assert listed["result"] == "Bravo won by 2 wkts" and listed["result_outcome"] is None
