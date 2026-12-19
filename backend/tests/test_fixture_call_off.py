"""Match day, not enough players: call the match off and play it another day
(tournament.py call_off_fixture). Attendance for the day is taken back, the
old auction stays as history, and the match goes back to its group to be
scheduled again with fresh voting and a fresh auction."""
from datetime import timedelta

from bson import ObjectId

from app import mongo
from app.utils.time_utils import now_ist, utcnow


def _teams(client, admin_headers):
    ids = []
    for name in ("Alpha", "Bravo"):
        res = client.post("/api/admin/tournament/teams", json={"name": name, "group": "A"}, headers=admin_headers)
        ids.append(res.get_json()["team"]["id"])
    return ids


def _day(n):
    return (now_ist() + timedelta(days=n)).date().isoformat()


def _scheduled(client, admin_headers, days=0):
    t = _teams(client, admin_headers)
    res = client.post("/api/admin/tournament/fixtures", json={
        "group": "A", "team1_id": t[0], "team2_id": t[1], "date": _day(days), "time": "23:00"}, headers=admin_headers)
    f = res.get_json()["fixture"]
    w = mongo.db.voting_windows.find_one({"slot_id": f["match_slot_id"], "is_active": True})
    return f, w


def _credit(make_user, slot_id, window_id, present, code):
    u = make_user("player", code, "pw", matches_present=3, total_matches=4)
    # what Mark attendance does: the credit plus +1 on the totals
    mongo.db.attendance_credits.insert_one({"slot_id": slot_id, "window_id": window_id, "user_id": str(u["_id"]),
                                            "present": present, "credited_at": utcnow()})
    mongo.db.users.update_one({"_id": u["_id"]}, {"$inc": {"matches_present": 1 if present else 0, "total_matches": 1}})
    return u["_id"]


def _call_off(client, admin_headers, fid, reason="Not enough players"):
    return client.post(f"/api/admin/tournament/fixtures/{fid}/call-off", json={"reason": reason}, headers=admin_headers)


def test_call_off_after_a_completed_auction_then_reschedule(client, admin_headers, make_user):
    f, w = _scheduled(client, admin_headers)
    wid = str(w["_id"])
    here = _credit(make_user, f["match_slot_id"], wid, True, "P1")
    away = _credit(make_user, f["match_slot_id"], wid, False, "P2")
    aid = mongo.db.auctions.insert_one({"window_id": wid, "slot_id": f["match_slot_id"], "status": "completed",
                                        "created_at": utcnow()}).inserted_id

    res = _call_off(client, admin_headers, f["id"])
    assert res.status_code == 200, res.get_json()
    assert res.get_json()["attendance_reversed"] == 2

    # attendance back to exactly what it was before that day
    for uid in (here, away):
        u = mongo.db.users.find_one({"_id": uid})
        assert (u["matches_present"], u["total_matches"]) == (3, 4)
    assert mongo.db.attendance_credits.count_documents({"window_id": wid}) == 0
    # old window retired as cancelled; auction kept as history
    old = mongo.db.voting_windows.find_one({"_id": w["_id"]})
    assert old["is_cancelled"] and not old["is_active"] and old["cancel_reason"] == "Not enough players"
    assert mongo.db.auctions.find_one({"_id": aid})["called_off"] is True
    assert mongo.db.match_slots.find_one({"_id": ObjectId(f["match_slot_id"])})["is_active"] is False

    # back in group A, unscheduled, with its history
    listed = client.get("/api/tournament/fixtures", headers=admin_headers).get_json()["fixtures"][0]
    assert listed["group"] == "A" and listed["date"] is None
    assert listed.get("auction_id") is None
    assert listed["called_off"][0]["reason"] == "Not enough players"
    assert listed["called_off"][0]["date"] == f["date"]
    # gone from This week
    assert all(m["slot_id"] != f["match_slot_id"] for m in client.get("/api/admin/overview", headers=admin_headers).get_json()["matches"])

    # reschedule: same slot, fresh active window, auction allowed again
    res = client.put(f"/api/admin/tournament/fixtures/{f['id']}", json={"date": _day(2), "time": "18:00"}, headers=admin_headers)
    assert res.status_code == 200, res.get_json()
    assert res.get_json()["match_slot_id"] == f["match_slot_id"]
    new = mongo.db.voting_windows.find_one({"slot_id": f["match_slot_id"], "is_active": True})
    assert new and new["_id"] != w["_id"] and not new.get("is_cancelled")
    assert mongo.db.match_slots.find_one({"_id": ObjectId(f["match_slot_id"])})["is_active"] is True
    listed = client.get("/api/tournament/fixtures", headers=admin_headers).get_json()["fixtures"][0]
    assert listed["date"] == _day(2) and listed.get("auction_id") is None
    assert any(m["slot_id"] == f["match_slot_id"] for m in client.get("/api/admin/overview", headers=admin_headers).get_json()["matches"])


def test_a_match_cancelled_the_old_way_can_be_rescheduled(client, admin_headers):
    """Voting windows › Cancel Match after the auction used to leave the match
    stuck: the "auction exists" rule refused any new date."""
    f, w = _scheduled(client, admin_headers)
    mongo.db.auctions.insert_one({"window_id": str(w["_id"]), "status": "completed", "created_at": utcnow()})
    assert client.post("/api/admin/window/cancel", json={"slot_id": f["match_slot_id"], "reason": "Rain"},
                       headers=admin_headers).status_code == 200
    res = client.put(f"/api/admin/tournament/fixtures/{f['id']}", json={"date": _day(3)}, headers=admin_headers)
    assert res.status_code == 200, res.get_json()
    # ...and the rescheduled match can itself be called off again
    assert _call_off(client, admin_headers, f["id"]).status_code == 200


def test_call_off_rules(client, admin_headers, make_user, auth_header):
    f, w = _scheduled(client, admin_headers)
    assert _call_off(client, admin_headers, f["id"], reason="  ").status_code == 400
    player = auth_header(make_user("player", "PX", "pw"))
    assert _call_off(client, player, f["id"]).status_code == 403
    # an auction still running must be finished first
    a = mongo.db.auctions.insert_one({"window_id": str(w["_id"]), "status": "active", "created_at": utcnow()}).inserted_id
    assert _call_off(client, admin_headers, f["id"]).status_code == 409
    mongo.db.auctions.update_one({"_id": a}, {"$set": {"status": "completed"}})
    # a result means it was played
    client.put(f"/api/admin/tournament/fixtures/{f['id']}", json={"result": "Alpha won"}, headers=admin_headers)
    assert _call_off(client, admin_headers, f["id"]).status_code == 400
    assert _call_off(client, admin_headers, "nope").status_code == 404


def test_cannot_call_off_an_unscheduled_match(client, admin_headers):
    t = _teams(client, admin_headers)
    f = client.post("/api/admin/tournament/fixtures", json={"group": "A", "team1_id": t[0], "team2_id": t[1]},
                    headers=admin_headers).get_json()["fixture"]
    assert _call_off(client, admin_headers, f["id"]).status_code == 400
