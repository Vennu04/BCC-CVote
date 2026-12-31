"""Bulk "who's playing", per-match groups (odd/even) and bulk attendance."""
import itertools
from datetime import timedelta

import pytest

from app import mongo
from app.indexes import ensure_indexes
from app.services.auction_plan import GROUPS, suggest_balance
from app.utils.time_utils import utcnow

EPA, EPB, P, PB, C = GROUPS


@pytest.fixture(autouse=True)
def real_indexes(app):
    """These features rely on unique indexes, so test with them as in prod."""
    ensure_indexes(mongo.db)
    yield
    for name in mongo.db.list_collection_names():
        mongo.db[name].drop_indexes()  # other tests insert partial documents


@pytest.fixture()
def people(make_user):
    def _make(spec):
        out, n = [], 0
        for cat, count in spec:
            for _ in range(count):
                out.append(make_user("player", f"M{n}", "pw", name=f"Man{n:02d}", auction_category=cat,
                                     batting_average=50 - n, bowling_average=20 + n, strike_rate=120, economy=7))
                n += 1
        return out
    return _make


def ids(users):
    return [str(u["_id"]) for u in users]


def put_playing(client, h, slot, changes):
    return client.put(f"/api/admin/match/{slot}/playing", headers=h, json={"changes": changes})


def mark_in(client, h, slot, users):
    return put_playing(client, h, slot, [{"user_id": u, "availability": "available"} for u in ids(users)])


# ── who's playing ──

def test_bulk_mark_then_clear(client, admin_headers, people, make_slot_and_window):
    slot, window = make_slot_and_window(closes_at=utcnow() - timedelta(minutes=5))  # works after voting closed
    men = people([(P, 4)])
    assert mark_in(client, admin_headers, slot, men).get_json()["changed"] == 4
    assert mark_in(client, admin_headers, slot, men).get_json()["changed"] == 0  # saving again changes nothing
    assert mongo.db.votes.count_documents({}) == 4
    put_playing(client, admin_headers, slot, [{"user_id": ids(men)[0], "availability": None},
                                              {"user_id": ids(men)[1], "availability": "not_available"}])
    by = {p["id"]: p["answer"] for p in client.get(f"/api/admin/match/{slot}/playing", headers=admin_headers).get_json()["people"]}
    assert [by[i] for i in ids(men)] == [None, "not_available", "available", "available"]
    assert mongo.db.vote_overrides.count_documents({}) == 6  # every change is on record


def test_bulk_mark_is_all_or_nothing(client, admin_headers, people, make_slot_and_window):
    slot, _ = make_slot_and_window()
    men = people([(P, 1)])
    r = put_playing(client, admin_headers, slot, [{"user_id": ids(men)[0], "availability": "available"},
                                                  {"user_id": "f" * 24, "availability": "available"}])
    assert r.status_code == 400 and mongo.db.votes.count_documents({}) == 0
    for bad in ({"changes": []}, {"changes": "x"}, {"changes": [None]}, [], {"changes": [{"user_id": ids(men)[0], "availability": "yes"}]}):
        assert client.put(f"/api/admin/match/{slot}/playing", headers=admin_headers, json=bad).status_code == 400
    assert client.get("/api/admin/match/nope/playing", headers=admin_headers).status_code == 404


def test_match_captain_is_not_markable_and_players_are_refused(client, admin_headers, auth_header, make_user, people, make_slot_and_window):
    slot, _ = make_slot_and_window()
    cap = make_user("captain", "CAPX", "pw", team_name="HAWKS")
    from bson import ObjectId
    mongo.db.match_slots.update_one({"_id": ObjectId(slot)}, {"$set": {"team_a_name": "Hawks"}})
    assert put_playing(client, admin_headers, slot, [{"user_id": str(cap["_id"]), "availability": "available"}]).status_code == 400
    player = people([(P, 1)])[0]
    for method, path in (("get", f"/api/admin/match/{slot}/playing"), ("put", f"/api/admin/match/{slot}/playing"),
                         ("get", f"/api/admin/match/{slot}/pool"), ("put", f"/api/admin/match/{slot}/pool"),
                         ("get", f"/api/admin/match/{slot}/pool/suggest"), ("get", "/api/admin/attendance/match-list"),
                         ("get", "/api/admin/attendance/match"), ("put", "/api/admin/attendance/match")):
        assert getattr(client, method)(path, headers=auth_header(player), json={} if method == "put" else None).status_code == 403


# ── balance rule: every possible odd/even pattern ──

def test_suggestion_always_makes_every_group_even():
    for counts in itertools.product([0, 1, 2, 3], repeat=5):  # all 1,024 patterns
        _check_balanced(counts)


def _check_balanced(counts):
    by = {g: [f"{g}{i}" for i in range(n)] for g, n in zip(GROUPS, counts)}
    for missing in ([], ["new1"], ["new1", "new2"]):
        s = suggest_balance(by, missing, lambda g, i: list(i))
        home = {u: g for g, us in by.items() for u in us}
        final = {g: 0 for g in GROUPS}
        for u in list(home) + missing:
            if u not in s["sit_out"]:
                final[s["moves"].get(u, home.get(u))] += 1
        total = sum(counts) + len(missing)
        assert all(n % 2 == 0 for n in final.values())
        assert len(s["sit_out"]) == total % 2  # an even pool never loses anyone


# ── pool for one match ──

def test_one_tap_balance_then_auction_uses_it_and_profiles_never_change(client, admin_headers, make_user, people, make_slot_and_window):
    slot, _ = make_slot_and_window()
    a, b = make_user("captain", "CA", "pw"), make_user("captain", "CB", "pw")
    men = people([(EPA, 3), (EPB, 2), (P, 12), (PB, 4), (C, 3)])  # 24: EPA and C odd
    mark_in(client, admin_headers, slot, men)
    assert client.get(f"/api/admin/match/{slot}/pool", headers=admin_headers).get_json()["odd_groups"] == [EPA, C]
    body = {"slot_id": slot, "captain_a_id": str(a["_id"]), "captain_b_id": str(b["_id"])}
    assert client.post("/api/admin/auction", headers=admin_headers, json=body).status_code == 400

    s = client.get(f"/api/admin/match/{slot}/pool/suggest", headers=admin_headers).get_json()
    assert len(s["changes"]) == 1 and s["changes"][0]["to"] == C and s["result"]["ready"]
    assert client.get(f"/api/admin/match/{slot}/pool", headers=admin_headers).get_json()["odd_groups"]  # only a suggestion so far
    saved = client.put(f"/api/admin/match/{slot}/pool", headers=admin_headers, json=s["plan"]).get_json()
    assert saved["ready"] and saved["total"] == 24

    preview = client.get("/api/admin/auction/preview", headers=admin_headers, query_string=body).get_json()
    assert preview["is_balanced"] and preview["total_voters"] == 24
    res = client.post("/api/admin/auction", headers=admin_headers, json=body)
    assert res.status_code == 201, res.get_json()
    moved = s["changes"][0]["id"]
    assert mongo.db.auction_players.find_one({"user_id": moved})["category"] == C
    assert [u["auction_category"] for u in mongo.db.users.find({"role": "player"}).sort("team_code", 1)].count(EPA) == 3

    # once the auction exists nothing about its players can change underneath it
    assert client.put(f"/api/admin/match/{slot}/pool", headers=admin_headers, json={}).status_code == 409
    assert put_playing(client, admin_headers, slot, [{"user_id": moved, "availability": None}]).status_code == 409


def test_odd_total_sits_one_out_and_is_left_out_of_the_auction(client, admin_headers, make_user, people, make_slot_and_window):
    slot, _ = make_slot_and_window()
    a, b = make_user("captain", "CA", "pw"), make_user("captain", "CB", "pw")
    mark_in(client, admin_headers, slot, people([(P, 20), (C, 1)]))
    s = client.get(f"/api/admin/match/{slot}/pool/suggest", headers=admin_headers).get_json()
    assert [c["to"] for c in s["changes"]] == ["sit_out"]
    client.put(f"/api/admin/match/{slot}/pool", headers=admin_headers, json=s["plan"])
    assert client.post("/api/admin/auction", headers=admin_headers, json={
        "slot_id": slot, "captain_a_id": str(a["_id"]), "captain_b_id": str(b["_id"])}).status_code == 201
    assert mongo.db.auction_players.count_documents({}) == 20
    assert not mongo.db.auction_players.find_one({"user_id": s["plan"]["sit_out"][0]})


def test_player_without_a_group_gets_one_for_this_match(client, admin_headers, people, make_user, make_slot_and_window):
    slot, _ = make_slot_and_window()
    new = make_user("player", "NEWP", "pw")
    mark_in(client, admin_headers, slot, people([(P, 20), (C, 1)]) + [new])
    s = client.get(f"/api/admin/match/{slot}/pool/suggest", headers=admin_headers).get_json()
    assert s["plan"]["moves"] == {str(new["_id"]): C} and s["plan"]["sit_out"] == [] and s["result"]["ready"]


def test_pool_validation_and_dropouts(client, admin_headers, people, make_slot_and_window):
    slot, window = make_slot_and_window()
    men = people([(P, 4)])
    mark_in(client, admin_headers, slot, men)
    put = lambda body: client.put(f"/api/admin/match/{slot}/pool", headers=admin_headers, json=body)
    assert put({"moves": {ids(men)[0]: "nonsense"}}).status_code == 400
    assert put({"moves": {"f" * 24: C}}).status_code == 409
    assert put({"sit_out": ["f" * 24]}).status_code == 409
    assert put({"sit_out": "x"}).status_code == 400
    assert put({"moves": {ids(men)[0]: P}}).get_json()["plan"]["moves"] == {}  # own group isn't a move
    put({"moves": {ids(men)[0]: C}, "sit_out": [ids(men)[1]]})
    # the moved player drops out: their move no longer counts for anything
    put_playing(client, admin_headers, slot, [{"user_id": ids(men)[0], "availability": "not_available"}])
    board = client.get(f"/api/admin/match/{slot}/pool", headers=admin_headers).get_json()
    assert board["counts"][C] == 0 and board["counts"][P] == 2 and board["plan"]["moves"] == {}
    # "start again" puts everyone back
    assert put({}).get_json()["plan"] == {"moves": {}, "sit_out": [], "captains": []}


def test_a_new_window_starts_with_no_plan(client, admin_headers, people, make_slot_and_window):
    slot, window = make_slot_and_window()
    men = people([(P, 2)])
    mark_in(client, admin_headers, slot, men)
    client.put(f"/api/admin/match/{slot}/pool", headers=admin_headers, json={"sit_out": [ids(men)[0]]})
    mongo.db.voting_windows.update_many({}, {"$set": {"is_active": False}})
    mongo.db.voting_windows.insert_one({"slot_id": slot, "is_active": True, "opens_at": utcnow(),
                                        "closes_at": utcnow() + timedelta(hours=1), "created_at": utcnow()})
    assert client.get(f"/api/admin/match/{slot}/pool", headers=admin_headers).get_json()["plan"] == {"moves": {}, "sit_out": [], "captains": []}


def test_chosen_captains_leave_the_groups_and_survive_a_reset(client, admin_headers, make_user, people, make_slot_and_window):
    slot, _ = make_slot_and_window()
    a = make_user("captain", "CA", "pw", auction_category=P)
    b = make_user("captain", "CB", "pw", auction_category=C)
    men = people([(P, 20)])
    mark_in(client, admin_headers, slot, men + [a, b])
    assert client.get(f"/api/admin/match/{slot}/pool", headers=admin_headers).get_json()["odd_groups"] == [P, C]
    put = lambda cs: client.put(f"/api/admin/match/{slot}/captains", headers=admin_headers, json={"captain_ids": cs})
    assert put(ids([a])).status_code == 400 and put(ids([a, a])).status_code == 400 and put(ids([a, men[0]])).status_code == 400
    board = put(ids([a, b])).get_json()
    assert board["ready"] and [c["id"] for c in board["captains"]] == ids([a, b])
    client.put(f"/api/admin/match/{slot}/pool", headers=admin_headers, json={})
    assert [c["id"] for c in client.get(f"/api/admin/match/{slot}/pool", headers=admin_headers).get_json()["captains"]] == ids([a, b])


# ── who turned up ──

def stats(user):
    u = mongo.db.users.find_one({"_id": user["_id"]})
    return u.get("matches_present"), u.get("total_matches"), u.get("attendance_percentage")


def save_att(client, h, window, present, absent=(), removed=()):
    return client.put("/api/admin/attendance/match", headers=h, json={
        "window_id": window, "present": ids(present), "absent": ids(absent), "removed": ids(removed)})


def test_bulk_attendance_saves_once_and_can_be_corrected(client, admin_headers, people, make_slot_and_window):
    slot, window = make_slot_and_window()
    men = people([(P, 3)])
    mongo.db.users.update_one({"_id": men[0]["_id"]}, {"$set": {"matches_present": 3, "total_matches": 4, "attendance_percentage": 75.0}})
    mark_in(client, admin_headers, slot, men)
    r = save_att(client, admin_headers, window, men[:2], men[2:])
    assert r.status_code == 200 and r.get_json()["changed"] == 3
    assert stats(men[0]) == (4, 5, 80.0) and stats(men[1]) == (1, 1, 100.0)
    assert stats(men[2]) == (0, 1, 0.0)  # an absence counts as a match missed
    assert save_att(client, admin_headers, window, men[:2], men[2:]).get_json()["changed"] == 0  # saved twice, counted once
    assert stats(men[0]) == (4, 5, 80.0)
    # reopening shows what was saved; switching someone moves only the difference
    view = client.get("/api/admin/attendance/match", headers=admin_headers, query_string={"window_id": window}).get_json()
    assert view["saved"] and [p["present"] for p in view["people"]] == [True, True, False]
    save_att(client, admin_headers, window, men[1:], men[:1])
    assert stats(men[0]) == (3, 5, 60.0) and stats(men[2]) == (1, 1, 100.0)
    # and nobody is counted again by the older "credit from votes"
    again = client.post("/api/admin/attendance/suggest/apply", headers=admin_headers, json={"slot_id": slot}).get_json()
    assert again["credited_count"] == 0


def test_removing_someone_puts_their_numbers_back(client, admin_headers, people, make_slot_and_window):
    _, window = make_slot_and_window()
    men = people([(P, 2)])
    save_att(client, admin_headers, window, men[:1], men[1:])
    save_att(client, admin_headers, window, [], [], men)
    assert stats(men[0]) == stats(men[1]) == (0, 0, None)
    assert mongo.db.attendance_credits.count_documents({}) == 0


def test_credits_from_before_absences_count_as_present(client, admin_headers, people, make_slot_and_window):
    slot, window = make_slot_and_window()
    men = people([(P, 1)])
    mark_in(client, admin_headers, slot, men)
    client.post("/api/admin/attendance/suggest/apply", headers=admin_headers, json={"slot_id": slot})
    assert stats(men[0]) == (1, 1, 100.0)
    assert save_att(client, admin_headers, window, men).get_json()["changed"] == 0
    save_att(client, admin_headers, window, [], men)
    assert stats(men[0]) == (0, 1, 0.0)


def test_attendance_lists_each_captains_team_after_the_auction(client, admin_headers, make_auction_setup):
    s = make_auction_setup([(P, 30, 20)] * 20)
    aid = client.post("/api/admin/auction", headers=admin_headers, json={
        "slot_id": s["slot_id"], "captain_a_id": str(s["captain_a"]["_id"]), "captain_b_id": str(s["captain_b"]["_id"])}).get_json()["auction_id"]
    for i, v in enumerate(s["voters"]):
        owner = s["captain_a"] if i % 2 else s["captain_b"]
        mongo.db.auction_players.update_one({"auction_id": aid, "user_id": str(v["_id"])}, {"$set": {"sold_to": str(owner["_id"])}})
    view = client.get("/api/admin/attendance/match", headers=admin_headers, query_string={"window_id": s["window_id"]}).get_json()
    teams = [p["team"] for p in view["people"]]
    assert teams.count("a") == teams.count("b") == 10 and len(view["teams"]) == 2
    # captains aren't on the tick list ("Select all" must skip them) but can be added
    assert not any(p["is_captain"] for p in view["people"])
    assert {"Captain A", "Captain B"} <= {o["name"] for o in view["others"]}


def test_attendance_validation_and_match_list(client, admin_headers, people, make_slot_and_window):
    _, window = make_slot_and_window()
    men = people([(P, 1)])
    put = lambda body: client.put("/api/admin/attendance/match", headers=admin_headers, json=body).status_code
    assert put({"window_id": window, "present": ids(men), "absent": ids(men)}) == 400
    assert put({"window_id": window, "present": ["f" * 24]}) == 400
    assert put({"window_id": window}) == 400 and put({"window_id": "x", "present": []}) == 404
    rows = client.get("/api/admin/attendance/match-list", headers=admin_headers).get_json()["matches"]
    assert [r["window_id"] for r in rows] == [window] and rows[0]["saved"] is False


def test_overview_follows_the_plan_and_saved_attendance(client, admin_headers, people, make_slot_and_window):
    slot, window = make_slot_and_window(closes_at=utcnow() - timedelta(minutes=1))
    from app.utils.time_utils import now_ist
    from bson import ObjectId
    mongo.db.match_slots.update_one({"_id": ObjectId(slot)}, {"$set": {
        "is_adhoc": True, "match_date": (now_ist().date() + timedelta(days=2)).isoformat()}})
    men = people([(P, 3)])
    mark_in(client, admin_headers, slot, men)
    get = lambda: client.get("/api/admin/overview", headers=admin_headers).get_json()["matches"][0]
    assert get()["odd_groups"] == [P]
    client.put(f"/api/admin/match/{slot}/pool", headers=admin_headers, json={"sit_out": ids(men)[:1]})
    save_att(client, admin_headers, window, men[:1], men[1:])
    m = get()
    assert m["odd_groups"] == [] and m["sitting_out"] == 1 and m["attendance_saved"] is True


# ── adding someone at the ground ──

def test_add_player_with_group_and_automatic_code(client, admin_headers):
    add = lambda **b: client.post("/api/admin/players", headers=admin_headers, json=b)
    r = add(name="Mahesh Kumar", auto_code=True, auction_category=C)
    assert r.status_code == 201 and r.get_json()["player"]["team_code"] == "MAHES" and r.get_json()["player"]["auction_category"] == C
    assert add(name="Mahesh R", auto_code=True).get_json()["player"]["team_code"] == "MAHES2"
    assert add(name="X", auto_code=True, auction_category="bad").status_code == 400
    assert add(name="").status_code == 400
    auto = add(name="No Code").get_json()  # a code and a random password are made automatically
    assert auto["player"]["team_code"] == "NOCOD" and len(auto["password"]) == 8 and auto["password"] != "nocod"


# ── picking players and groups in one save ──

def test_tick_players_and_set_their_groups_in_one_save(client, admin_headers, people, make_slot_and_window):
    slot, _ = make_slot_and_window()  # voting still open
    men = people([(P, 5), (C, 1)])
    u = ids(men)
    put = lambda body: client.put(f"/api/admin/match/{slot}/playing", headers=admin_headers, json=body)
    assert put({"changes": [{"user_id": i, "availability": "available"} for i in u], "groups": {u[0]: C}, "usual": {u[1]: PB}}).status_code == 200
    board = client.get(f"/api/admin/match/{slot}/pool", headers=admin_headers).get_json()
    assert board["counts"] == {EPA: 0, EPB: 0, P: 3, PB: 1, C: 2} and board["plan"]["moves"] == {u[0]: C}
    cat = lambda i: mongo.db.users.find_one({"_id": men[i]["_id"]})["auction_category"]
    assert cat(0) == P and cat(1) == PB  # this match only / for good
    # groups alone can be saved; moving back to the usual group is no move at all
    assert put({"groups": {u[0]: P, u[2]: C}}).status_code == 200
    assert client.get(f"/api/admin/match/{slot}/pool", headers=admin_headers).get_json()["plan"]["moves"] == {u[2]: C}
    assert put({"usual": {u[2]: EPA}}).status_code == 200  # a permanent change replaces this match's move
    assert client.get(f"/api/admin/match/{slot}/pool", headers=admin_headers).get_json()["plan"]["moves"] == {}
    people_now = {p["id"]: p for p in client.get(f"/api/admin/match/{slot}/playing", headers=admin_headers).get_json()["people"]}
    assert people_now[u[2]]["home"] == people_now[u[2]]["category"] == EPA


def test_groups_are_refused_for_people_not_playing_and_nothing_is_saved(client, admin_headers, people, make_slot_and_window):
    slot, _ = make_slot_and_window()
    men = people([(P, 2)])
    u = ids(men)
    put = lambda body: client.put(f"/api/admin/match/{slot}/playing", headers=admin_headers, json=body).status_code
    assert put({"changes": [{"user_id": u[0], "availability": "available"}], "groups": {u[1]: C}}) == 409
    assert put({"groups": {u[0]: C}}) == 409 and put({"usual": {u[0]: C}}) == 409
    assert put({"changes": [{"user_id": u[0], "availability": "available"}], "groups": {u[0]: "x"}}) == 400
    assert put({"groups": "x"}) == 400 and put({"usual": []}) == 400 and put({}) == 400
    assert mongo.db.votes.count_documents({}) == 0 and mongo.db.users.find_one({"_id": men[0]["_id"]})["auction_category"] == P


def test_pool_screen_can_change_the_usual_group_of_several(client, admin_headers, people, make_slot_and_window):
    slot, _ = make_slot_and_window()
    men = people([(P, 4)])
    u = ids(men)
    mark_in(client, admin_headers, slot, men)
    r = client.put(f"/api/admin/match/{slot}/pool", headers=admin_headers,
                   json={"moves": {u[0]: C, u[2]: PB}, "sit_out": [], "usual": {u[0]: C, u[1]: C}}).get_json()
    assert r["plan"]["moves"] == {u[2]: PB} and r["counts"][C] == 2 and r["counts"][PB] == 1
    assert [x["auction_category"] for x in mongo.db.users.find({"role": "player"}).sort("team_code", 1)] == [C, C, P, P]
    assert client.put(f"/api/admin/match/{slot}/pool", headers=admin_headers, json={"usual": {"f" * 24: C}}).status_code == 409


# ── the whole line-up in one save, then close ──

@pytest.fixture()
def lineup(client, admin_headers, auth_header, make_user, people, make_slot_and_window):
    """24 players in even groups picked in one go, plus two captains."""
    def _make(spec=((EPA, 4), (EPB, 4), (P, 8), (PB, 4), (C, 4)), **window):
        slot, win = make_slot_and_window(**window)
        caps = ids([make_user("captain", f"CC{i}", "pw", name=f"Cap {i}") for i in range(2)])
        men = ids(people(list(spec)))
        put = lambda body, h=admin_headers: client.put(f"/api/admin/match/{slot}/playing", headers=h, json=body)
        return slot, win, caps, men, put, {"changes": [{"user_id": u, "availability": "available"} for u in men], "captains": caps}
    return _make


def window_of(slot):
    return mongo.db.voting_windows.find_one({"slot_id": slot})


def test_one_save_picks_closes_and_the_auction_can_be_created(client, admin_headers, lineup):
    slot, _, caps, men, put, body = lineup()
    r = put({**body, "groups": {men[0]: C, men[4]: C}, "usual": {men[1]: EPB, men[5]: EPA}, "sit_out": {men[2]: True, men[3]: True}, "close": True})
    assert r.status_code == 409 and "odd" in r.get_json()["error"]  # EPA 4-1-1-2+1 = 1
    assert mongo.db.votes.count_documents({}) == 0 and window_of(slot)["closes_at"] > utcnow()
    r = put({**body, "groups": {men[0]: C, men[1]: C}, "sit_out": {men[2]: True, men[3]: True}, "close": True})
    assert r.status_code == 200 and r.get_json()["message"] == "List closed — 22 players"
    w = window_of(slot)
    assert w["closes_at"] <= utcnow() and w["auction_plan"]["captains"] == caps
    assert mongo.db.attendance_credits.count_documents({}) == 0  # only when asked
    view = client.get(f"/api/admin/match/{slot}/playing", headers=admin_headers).get_json()
    assert view["closed"] and [c["id"] for c in view["captains"]] == caps
    assert {p["id"] for p in view["people"] if p["sits_out"]} == set(men[2:4])
    r = client.post("/api/admin/auction", headers=admin_headers, json={"slot_id": slot, "captain_a_id": caps[0], "captain_b_id": caps[1]})
    assert r.status_code == 201, r.get_json()
    assert mongo.db.auction_players.count_documents({}) == 22
    assert put({"sit_out": {men[2]: False}}).status_code == 409  # locked now


@pytest.mark.parametrize("spec, text", [
    (((P, 23), (C, 1)), "Power All-rounders, Classic are odd"),
    (((P, 4),), "Only 4 players"),
    (((P, 23), (None, 1)), "odd"),
    (((P, 22), (None, 1)), "no group"),
])
def test_close_is_refused_until_ready_and_changes_nothing(lineup, spec, text):
    slot, _, _, _, put, body = lineup(spec)
    r = put({**body, "close": True})
    assert r.status_code == 409 and text in r.get_json()["error"]
    assert mongo.db.votes.count_documents({}) == 0 and "auction_plan" not in window_of(slot)


def test_close_needs_both_captains_and_a_full_admin(lineup, auth_header, make_user):
    slot, _, caps, men, put, body = lineup()
    assert "captains" in put({"changes": body["changes"], "close": True}).get_json()["error"]
    for bad in ([caps[0]], [caps[0], caps[0]], [caps[0], men[0]], "x", ["nope", caps[0]]):
        assert put({"captains": bad}).status_code == 400
    org = auth_header(make_user("organizer", "ORGL", "pw"))
    assert put({**body, "close": True}, org).status_code == 403 and mongo.db.votes.count_documents({}) == 0
    assert put(body, org).status_code == 200 and window_of(slot)["closes_at"] > utcnow()  # can still save
    assert put({"close": True}, auth_header(make_user("player", "PLRX", "pw"))).status_code == 403


def test_someone_answering_meanwhile_stops_the_close(lineup, make_vote, make_user):
    slot, win, _, _, put, body = lineup()
    late = make_user("player", "LATE", "pw", name="Late", auction_category=P)
    make_vote(late["_id"], slot, win)
    assert put({**body, "close": True}).status_code == 409
    body["changes"].append({"user_id": str(late["_id"]), "availability": "not_available"})
    assert put({**body, "close": True}).status_code == 200


def test_a_new_captain_leaves_the_pool_and_marking_present_skips_captains(lineup, make_user):
    slot, win, caps, men, put, body = lineup()
    new = str(make_user("captain", "NEWC", "pw", name="New", auction_category=P)["_id"])
    put({**body, "changes": body["changes"] + [{"user_id": new, "availability": "available"}]})
    assert put({"close": True}).status_code == 409  # 9 in Power
    assert put({"captains": [new, caps[1]], "sit_out": {men[0]: True, men[1]: True}, "close": True, "mark_present": True}).status_code == 200
    credited = {c["user_id"] for c in mongo.db.attendance_credits.find({})}
    assert credited == set(men[2:]) and window_of(slot)["attendance_saved_at"]
    assert put({"close": True, "mark_present": True}).status_code == 200  # again: nobody counted twice
    assert all(u["total_matches"] == 1 for u in mongo.db.users.find({"auction_category": C}))


def test_sit_out_comes_and_goes_and_ends_when_they_leave(lineup):
    slot, _, _, men, put, body = lineup()
    assert put({**body, "sit_out": {men[0]: True, men[1]: True}}).status_code == 200
    assert put({"sit_out": {men[0]: False}}).status_code == 200 and window_of(slot)["auction_plan"]["sit_out"] == [men[1]]
    assert put({"changes": [{"user_id": men[1], "availability": None}]}).status_code == 200
    assert window_of(slot)["auction_plan"]["sit_out"] == []
    assert put({"sit_out": {men[1]: True}}).status_code == 409  # not playing
    assert put({"sit_out": {men[2]: "yes"}}).status_code == 400 and put({"sit_out": [men[2]]}).status_code == 400


def test_closing_before_voting_opened_sends_no_opening_message(lineup):
    slot, _, _, _, put, body = lineup(opens_at=utcnow() + timedelta(hours=1), closes_at=utcnow() + timedelta(hours=9))
    assert put({**body, "close": True}).status_code == 200
    w = window_of(slot)
    assert w["opens_at"] <= utcnow() and w["closes_at"] <= utcnow() and w["notified_at"]


def test_closing_an_already_closed_list_keeps_its_time(lineup, auth_header, make_user):
    closed = utcnow() - timedelta(days=1)
    slot, _, _, _, put, body = lineup(closes_at=closed)
    assert put({**body, "close": True}).status_code == 200
    assert put({"close": True}, auth_header(make_user("organizer", "ORGC", "pw"))).status_code == 200  # nothing left to close
    assert abs((window_of(slot)["closes_at"] - closed).total_seconds()) < 1


def test_suggestion_for_a_lineup_not_saved_yet(client, admin_headers, lineup):
    slot, _, _, men, put, _ = lineup(((P, 5), (C, 5)))
    post = lambda players: client.post(f"/api/admin/match/{slot}/pool/suggest", headers=admin_headers, json={"players": players})
    r = post({u: (P if i < 5 else C) for i, u in enumerate(men)}).get_json()
    assert r["result"]["odd_groups"] == [] and len(r["changes"]) == 1
    r = post({u: (P if i < 5 else None) for i, u in enumerate(men[:6])}).get_json()
    assert r["result"]["odd_groups"] == [] and r["result"]["missing"] == []
    assert post({"f" * 24: P}).status_code == 409 and post({men[0]: "x"}).status_code == 409 and post([]).status_code == 409
    assert mongo.db.votes.count_documents({}) == 0 and "auction_plan" not in window_of(slot)
