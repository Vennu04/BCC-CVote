"""The live-auction experience (2026-12): bid countdown ("going once, going
twice, sold"), sold/unsold moments, spectators, reactions, cancelling the
last bid, presence, the post-auction summary and the live stream."""
from bson import ObjectId
from datetime import timedelta

from app import mongo
from app.utils.time_utils import utcnow


def _setup(client, admin_headers, auth_header, make_auction_setup, n=20, countdown=None):
    setup = make_auction_setup([("power", None, None)] * n)
    res = client.post("/api/admin/auction", json={
        "slot_id": setup["slot_id"],
        "captain_a_id": str(setup["captain_a"]["_id"]),
        "captain_b_id": str(setup["captain_b"]["_id"]),
    }, headers=admin_headers)
    auction_id = res.get_json()["auction_id"]
    if countdown is not None:
        client.put("/api/admin/settings/auction-rules", json={"bid_countdown_seconds": countdown}, headers=admin_headers)
    client.post(f"/api/admin/auction/{auction_id}/start", headers=admin_headers)
    return auction_id, auth_header(setup["captain_a"]), auth_header(setup["captain_b"]), setup


def _get(client, headers, auction_id):
    return client.get(f"/api/auction/{auction_id}", headers=headers).get_json()


def _age_last_action(auction_id, seconds):
    """Pretend the last bid/pass happened `seconds` ago (and the player was
    released just before it, so it still belongs to this round)."""
    last = mongo.db.auction_bids.find_one({"auction_id": auction_id}, sort=[("created_at", -1)])
    mongo.db.auction_bids.update_one({"_id": last["_id"]}, {"$set": {"created_at": utcnow() - timedelta(seconds=seconds)}})
    mongo.db.auctions.update_one({"_id": ObjectId(auction_id)},
                                 {"$set": {"current_player_released_at": utcnow() - timedelta(seconds=seconds + 2)}})


def test_countdown_sells_to_the_leader_when_the_other_captain_is_silent(client, admin_headers, auth_header, make_auction_setup):
    auction_id, cap_a, cap_b, _ = _setup(client, admin_headers, auth_header, make_auction_setup)
    player_id = _get(client, admin_headers, auction_id)["current_player"]["id"]
    assert client.post(f"/api/auction/{auction_id}/bid", json={"amount": 9}, headers=cap_a).status_code == 200

    state = _get(client, admin_headers, auction_id)
    assert state["countdown"]["kind"] == "bid"
    assert state["bid_countdown_seconds"] == 20

    _age_last_action(auction_id, 21)
    after = _get(client, admin_headers, auction_id)
    sold = mongo.db.auction_players.find_one({"_id": ObjectId(player_id)})
    assert sold["status"] == "sold" and sold["sold_price"] == 9
    assert after["last_event"]["kind"] == "sold"
    assert after["last_event"]["player_name"]
    assert after["last_event"]["price"] == 9
    assert mongo.db.auction_bids.find_one({"auction_id": auction_id, "action": "drop", "auto": True})
    assert after["current_player"]["id"] != player_id  # moved on


def test_countdown_waits_until_it_runs_out(client, admin_headers, auth_header, make_auction_setup):
    auction_id, cap_a, _, _ = _setup(client, admin_headers, auth_header, make_auction_setup)
    player_id = _get(client, admin_headers, auction_id)["current_player"]["id"]
    client.post(f"/api/auction/{auction_id}/bid", json={"amount": 9}, headers=cap_a)
    _age_last_action(auction_id, 10)
    assert _get(client, admin_headers, auction_id)["current_player"]["id"] == player_id


def test_countdown_off_keeps_the_old_wait_for_both_captains(client, admin_headers, auth_header, make_auction_setup):
    auction_id, cap_a, _, _ = _setup(client, admin_headers, auth_header, make_auction_setup, countdown=0)
    player_id = _get(client, admin_headers, auction_id)["current_player"]["id"]
    client.post(f"/api/auction/{auction_id}/bid", json={"amount": 9}, headers=cap_a)
    _age_last_action(auction_id, 300)
    state = _get(client, admin_headers, auction_id)
    assert state["current_player"]["id"] == player_id
    assert state["countdown"] is None


def test_lone_pass_then_silence_is_unsold(client, admin_headers, auth_header, make_auction_setup):
    auction_id, cap_a, _, _ = _setup(client, admin_headers, auth_header, make_auction_setup)
    player_id = _get(client, admin_headers, auction_id)["current_player"]["id"]
    assert client.post(f"/api/auction/{auction_id}/drop", headers=cap_a).get_json()["message"] == "Dropped"
    assert _get(client, admin_headers, auction_id)["countdown"]["kind"] == "pass"
    _age_last_action(auction_id, 25)
    after = _get(client, admin_headers, auction_id)
    doc = mongo.db.auction_players.find_one({"_id": ObjectId(player_id)})
    assert doc["status"] == "available" and doc["deprioritized"] is True
    assert after["last_event"]["kind"] == "unsold"


def test_idle_countdown_shows_before_anyone_acts(client, admin_headers, auth_header, make_auction_setup):
    auction_id, _, _, _ = _setup(client, admin_headers, auth_header, make_auction_setup)
    cd = _get(client, admin_headers, auction_id)["countdown"]
    assert cd["kind"] == "idle" and cd["seconds"] == 30 and cd["ends_at_iso"]


def test_live_auction_is_private_then_everyone_sees_the_final_teams(client, admin_headers, auth_header, make_user, make_auction_setup):
    """Only the two captains and auction admins see a live auction; once it's
    completed anyone signed in sees the final teams -- with no numbers."""
    auction_id, cap_a, cap_b, _ = _setup(client, admin_headers, auth_header, make_auction_setup)
    client.post(f"/api/auction/{auction_id}/bid", json={"amount": 10}, headers=cap_a)
    fan = auth_header(make_user("player", "FAN", "pw"))
    assert client.get(f"/api/auction/{auction_id}", headers=fan).status_code == 403
    assert client.get(f"/api/auction/{auction_id}/stream", headers=fan).status_code == 403
    assert client.get(f"/api/auction/{auction_id}/release-log", headers=fan).status_code == 403
    assert _get(client, cap_a, auction_id).get("spectator") is None
    client.post(f"/api/auction/{auction_id}/drop", headers=cap_b)
    client.post(f"/api/admin/auction/{auction_id}/close", headers=admin_headers)
    view = _get(client, fan, auction_id)
    assert view["status"] == "completed" and view["spectator"] is True
    assert view["captain_b"]["points_remaining"] is None
    assert all(b["amount"] is None for b in view["bid_feed"])
    assert any(p["name"] for p in view["captain_a"]["roster"])


def test_admin_can_cancel_the_last_bid(client, admin_headers, auth_header, make_auction_setup):
    auction_id, cap_a, cap_b, _ = _setup(client, admin_headers, auth_header, make_auction_setup)
    client.post(f"/api/auction/{auction_id}/bid", json={"amount": 9}, headers=cap_a)
    client.post(f"/api/auction/{auction_id}/bid", json={"amount": 12}, headers=cap_b)
    res = client.post(f"/api/admin/auction/{auction_id}/void-last-bid", headers=admin_headers)
    assert res.status_code == 200
    state = _get(client, admin_headers, auction_id)
    assert state["current_player"]["current_high_bid"] == 9
    assert state["current_player"]["current_high_bidder"] == "Captain A"
    assert any("cancelled" in m["message"] for m in state["chat_feed"])
    # Captain B may bid again (the cancelled bid no longer counts)
    assert client.post(f"/api/auction/{auction_id}/bid", json={"amount": 10}, headers=cap_b).status_code == 200
    # Captains can't call it
    assert client.post(f"/api/admin/auction/{auction_id}/void-last-bid", headers=cap_a).status_code == 403


def test_cancel_needs_a_bid(client, admin_headers, auth_header, make_auction_setup):
    auction_id, _, _, _ = _setup(client, admin_headers, auth_header, make_auction_setup)
    assert client.post(f"/api/admin/auction/{auction_id}/void-last-bid", headers=admin_headers).status_code == 400


def test_reactions_and_presence(client, admin_headers, auth_header, make_user, make_auction_setup):
    auction_id, cap_a, _, _ = _setup(client, admin_headers, auth_header, make_auction_setup)
    fan = auth_header(make_user("player", "FAN", "pw"))
    assert client.post(f"/api/auction/{auction_id}/react", json={"emoji": "🔥"}, headers=fan).status_code == 403
    assert client.post(f"/api/auction/{auction_id}/react", json={"emoji": "🔥"}, headers=cap_a).status_code == 201
    assert client.post(f"/api/auction/{auction_id}/react", json={"emoji": "💩"}, headers=cap_a).status_code == 400
    _get(client, cap_a, auction_id)
    state = _get(client, admin_headers, auction_id)
    assert [r["emoji"] for r in state["reactions"]] == ["🔥"]
    assert state["presence"]["captain_a_online"] is True
    assert state["presence"]["captain_b_online"] is False
    assert state["presence"]["watching"] >= 2


def test_live_list(client, admin_headers, auth_header, make_user, make_auction_setup):
    auction_id, cap_a, _, _ = _setup(client, admin_headers, auth_header, make_auction_setup)
    fan = auth_header(make_user("player", "FAN", "pw"))
    assert client.get("/api/auction/live", headers=fan).get_json()["auctions"] == []
    for who in (admin_headers, cap_a):
        live = client.get("/api/auction/live", headers=who).get_json()["auctions"]
        assert [a["id"] for a in live] == [auction_id]
    assert live[0]["captain_a"] == "Captain A"


def test_summary_on_completion_has_no_prices(client, admin_headers, auth_header, make_auction_setup):
    auction_id, cap_a, cap_b, _ = _setup(client, admin_headers, auth_header, make_auction_setup)
    client.post(f"/api/auction/{auction_id}/bid", json={"amount": 9}, headers=cap_a)
    client.post(f"/api/auction/{auction_id}/bid", json={"amount": 10}, headers=cap_b)
    client.post(f"/api/auction/{auction_id}/drop", headers=cap_a)
    client.post(f"/api/admin/auction/{auction_id}/close", headers=admin_headers)
    state = _get(client, admin_headers, auction_id)
    assert state["status"] == "completed"
    s = state["summary"]
    assert s["total_bids"] == 2 and s["bidding_wars"] == 1
    assert s["most_contested"][0]["bids"] == 2
    assert s["first_pick_b"]
    assert "price" not in str(s)
    assert state["last_event"]["price"] is None


def test_stream_sends_the_auction(client, admin_headers, auth_header, make_auction_setup):
    auction_id, cap_a, _, _ = _setup(client, admin_headers, auth_header, make_auction_setup)
    res = client.get(f"/api/auction/{auction_id}/stream", headers=cap_a, buffered=False)
    assert res.status_code == 200
    assert res.mimetype == "text/event-stream"
    body = ""
    chunks = iter(res.response)
    for _ in range(20):
        chunk = next(chunks)
        body += chunk.decode() if isinstance(chunk, bytes) else chunk
        if "event: auction" in body:
            break
    res.close()
    assert "event: auction" in body
    assert f'"id":"{auction_id}"' in body.replace(" ", "")


def _first_event(client, headers, auction_id):
    import json
    res = client.get(f"/api/auction/{auction_id}/stream", headers=headers, buffered=False)
    body, chunks = "", iter(res.response)
    for _ in range(20):
        chunk = next(chunks)
        body += chunk.decode() if isinstance(chunk, bytes) else chunk
        if "event: auction" in body and "\n\n" in body.split("event: auction", 1)[1]:
            break
    res.close()
    return json.loads(body.split("event: auction\ndata: ", 1)[1].split("\n\n", 1)[0])


def test_stream_stamps_the_time_it_is_sent_not_when_it_was_built(client, admin_headers, auth_header, make_auction_setup):
    """A late joiner must get the current server time, or their countdown
    and SOLD-freshness checks are off by the payload's age."""
    import time
    from datetime import datetime
    auction_id, cap_a, cap_b, _ = _setup(client, admin_headers, auth_header, make_auction_setup)
    first = _first_event(client, cap_a, auction_id)
    time.sleep(2)
    second = _first_event(client, cap_b, auction_id)
    gap = datetime.fromisoformat(second["server_now_iso"]) - datetime.fromisoformat(first["server_now_iso"])
    assert gap.total_seconds() >= 1.5


def test_bid_feed_names_the_player_and_recent_sales_list_newest_first(client, admin_headers, auth_header, make_user, make_auction_setup):
    auction_id, cap_a, cap_b, setup = _setup(client, admin_headers, auth_header, make_auction_setup)
    first = _get(client, admin_headers, auction_id)["current_player"]
    client.post(f"/api/auction/{auction_id}/bid", json={"amount": 9}, headers=cap_a)
    state = _get(client, admin_headers, auction_id)
    assert state["bid_feed"][-1]["player_id"] == first["id"]
    assert state["recent_sales"] == []

    client.post(f"/api/auction/{auction_id}/drop", headers=cap_b)  # sold to A
    second = _get(client, admin_headers, auction_id)["current_player"]
    client.post(f"/api/auction/{auction_id}/bid", json={"amount": 8.5}, headers=cap_b)
    client.post(f"/api/auction/{auction_id}/drop", headers=cap_a)  # sold to B

    sales = _get(client, admin_headers, auction_id)["recent_sales"]
    assert [s["name"] for s in sales] == [second["name"], first["name"]]
    assert sales[0]["to_name"] == setup["captain_b"]["name"]
    assert "price" not in sales[0]

    fan = auth_header(make_user("player", "FAN2", "pw"))
    assert client.get(f"/api/auction/{auction_id}", headers=fan).status_code == 403
