"""
Control Centre overview — one call that tells an admin where every upcoming
match is on its way to an auction, and what still needs doing.

Each match walks the same four steps the Admin Guide teaches, in order:
voting → attendance → categories → auction. The to-do list is derived from
those same facts, so the Control Centre never has to be told what's pending —
it's recomputed from the live collections on every request. Read-only: no
writes happen here.
"""
from datetime import datetime, timedelta

from flask import Blueprint, jsonify

from .. import mongo
from ..utils.auth import admin_required
from ..utils.time_utils import (
    IST, effective_match_date_str, format_ist, is_voting_window_open, now_ist, utc_to_ist,
)
from .admin import VOTER_FILTER
from .auction import AUCTION_GROUPS, captains_for
from ..services.auction_plan import plan_for
from ..services.settings import get_auction_rules

overview_bp = Blueprint("overview", __name__)

HORIZON_DAYS = 21
GROUP_LABELS = {
    "extra_power_allrounder": "EP All-rounders",
    "extra_power_batsman": "EP Batsmen",
    "power": "Power All-rounders",
    "power_batsman": "Power Batters",
    "classic": "Classic",
}
AUCTION_EVENING_START = (19, 30)  # auctions run from 7:30 PM the evening before
WEEKEND_WEEKDAYS = (5, 6)  # Saturday, Sunday


def _match_label(slot):
    if slot.get("team_a_name") and slot.get("team_b_name"):
        return f"{slot['team_a_name']} vs {slot['team_b_name']}"
    return slot.get("description") or f"{slot.get('day', '')} {slot.get('time_of_day', '')}".strip()


def _window_state(window):
    if not window:
        return "none"
    if window.get("is_cancelled"):
        return "cancelled"
    if now_ist() < utc_to_ist(window["opens_at"]):
        return "scheduled"
    if is_voting_window_open(window["opens_at"], window["closes_at"]):
        return "open"
    return "closed"


def _steps(state, available, credited, odd, auction_status, saved=False):
    # An auction done offline counts as done once its teams are saved
    # ("offline_done"); just marked, it still waits for the teams.
    voting_done = state == "closed" or auction_status is not None
    auction_done = auction_status in ("completed", "offline_done")
    attendance_done = auction_done or saved or (available > 0 and credited >= available)
    categories_done = auction_status is not None or (voting_done and not odd)
    steps = []
    for key, done in (("voting", voting_done), ("attendance", attendance_done),
                      ("categories", categories_done), ("auction", auction_done)):
        steps.append({"key": key, "state": "done" if done else "todo"})
    # the first unfinished step is the one to work on now
    for s in steps:
        if s["state"] == "todo":
            s["state"] = "current"
            break
    return steps


@overview_bp.route("/admin/overview", methods=["GET"])
@admin_required
def admin_overview():
    now = now_ist()
    today = now.date()

    voters = list(mongo.db.users.find({"is_active": True, **VOTER_FILTER}, {"auction_category": 1}))
    voter_ids = {str(v["_id"]) for v in voters}
    category_of = {str(v["_id"]): v.get("auction_category") for v in voters}

    matches, todos = [], []
    for slot in mongo.db.match_slots.find({"is_active": {"$ne": False}, "is_test": {"$ne": True}}):
        date_str = effective_match_date_str(slot)
        try:
            match_date = datetime.strptime(date_str, "%Y-%m-%d").date() if date_str else None
        except ValueError:
            match_date = None
        if not match_date or match_date < today or match_date > today + timedelta(days=HORIZON_DAYS):
            continue

        sid = str(slot["_id"])
        window = mongo.db.voting_windows.find_one({"slot_id": sid, "is_active": True})
        state = _window_state(window)
        if state == "cancelled":
            continue
        wid = str(window["_id"]) if window else None

        available_ids, voted_ids = [], set()
        if window:
            for v in mongo.db.votes.find({"slot_id": sid, "window_id": wid}):
                if v["captain_id"] not in voter_ids:
                    continue
                voted_ids.add(v["captain_id"])
                if v["availability"] == "available":
                    available_ids.append(v["captain_id"])
        # The match's two captains are never auctioned, so they don't count
        # toward any category (they still count as "available" — they play).
        captains = captains_for(slot, window)
        captain_ids = {c["id"] for c in captains}
        by_group = {g: 0 for g in AUCTION_GROUPS}
        uncategorised = 0
        plan = plan_for(window)  # this match's own group changes and sit-outs
        for uid in available_ids:
            if uid in captain_ids or uid in plan["sit_out"]:
                continue
            cat = plan["moves"].get(uid) or category_of.get(uid)
            if cat in by_group:
                by_group[cat] += 1
            else:
                uncategorised += 1
        odd = [g for g in AUCTION_GROUPS if by_group[g] % 2]
        credited = mongo.db.attendance_credits.count_documents({"slot_id": sid, "window_id": wid, "present": {"$ne": False}}) if wid else 0
        attendance_saved = bool((window or {}).get("attendance_saved_at"))
        auction = mongo.db.auctions.find_one({"window_id": wid}, sort=[("created_at", -1)]) if wid else None
        auction_status = auction.get("status") if auction else None
        offline = (window or {}).get("auction_mode") == "offline"
        if offline and not auction:
            auction_status = "offline_done" if window.get("offline_teams_saved_at") else "offline"

        auction_date = match_date - timedelta(days=1)
        is_weekend = match_date.weekday() in WEEKEND_WEEKDAYS
        label = _match_label(slot)
        kickoff = slot.get("match_time") or slot.get("start_time") or ""

        matches.append({
            "slot_id": sid,
            "window_id": wid,
            "label": label,
            "group": slot.get("group"),
            "match_date": match_date.isoformat(),
            "kickoff": kickoff,
            "auction_date": auction_date.isoformat(),
            "is_weekend": is_weekend,
            "voting": {"state": state, "closes_at": format_ist(window["closes_at"]) if window else None},
            "counts": {
                "available": len(available_ids),
                "not_available": len(voted_ids) - len(available_ids),
                "yet_to_vote": len(voter_ids - voted_ids) if window else None,
                "by_group": by_group,
                "uncategorised": uncategorised,
            },
            "odd_groups": odd,
            "captains": captains,
            "attendance_credited": credited,
            "attendance_saved": attendance_saved,
            "sitting_out": sum(1 for uid in available_ids if uid in plan["sit_out"]),
            "auction": {"id": str(auction["_id"]), "status": auction_status} if auction else None,
            "offline": {"reason": window.get("offline_reason"), "by": window.get("offline_by_name"),
                        "teams_saved": bool(window.get("offline_teams_saved_at"))} if offline else None,
            "steps": _steps(state, len(available_ids), credited, odd, auction_status, attendance_saved),
        })

        if auction_status in ("completed", "offline_done"):
            continue
        if offline:
            todos.append({"level": "gold", "title": "Paste the teams of the offline auction", "detail": f"{label} · {match_date.strftime('%a %d %b')}",
                          "link": f"/manage/match/{sid}/offline"})
            continue
        where = f"{label} · {match_date.strftime('%a %d %b')}"
        h, m = AUCTION_EVENING_START
        evening_start = IST.localize(datetime.combine(auction_date, datetime.min.time()).replace(hour=h, minute=m))
        if state == "open" and now >= evening_start - timedelta(hours=1):
            todos.append({"level": "red", "title": "Close voting before the auction", "detail": where,
                          "link": "/manage/matches/windows"})
        if odd and not auction:
            names = ", ".join(f"{GROUP_LABELS[g]} ({by_group[g]})" for g in odd)
            todos.append({"level": "red", "title": f"Odd numbers: {names}", "detail": where,
                          "link": "/manage/auction/run"})
        min_pool = get_auction_rules()["min_pool_size"]
        if state == "closed" and not auction and len(available_ids) < min_pool:
            todos.append({"level": "red", "title": f"Only {len(available_ids)} available — an auction needs {min_pool}",
                          "detail": where, "link": "/manage/matches/windows"})
        if uncategorised > 2 and not auction:
            todos.append({"level": "gold", "title": f"{uncategorised} available players have no category",
                          "detail": f"{where} · captains don't need one", "link": "/manage/players/people"})
        if state == "closed" and available_ids and not attendance_saved and credited < len(available_ids):
            todos.append({"level": "blue", "title": "Credit attendance", "detail": f"{where} · {len(available_ids) - credited} to credit",
                          "link": "/manage/players/attendance"})
        if state == "open" and window and len(voter_ids - voted_ids) > 0:
            todos.append({"level": "info", "title": f"{len(voter_ids - voted_ids)} yet to vote", "detail": where,
                          "link": "/manage"})

    matches.sort(key=lambda m: (m["match_date"], m["kickoff"]))
    order = {"red": 0, "gold": 1, "blue": 2, "info": 3}
    todos.sort(key=lambda t: order[t["level"]])
    return jsonify({"matches": matches, "todos": todos})
