"""Sample data for trying things out: 2 tournaments, 8 teams, about 15 players
per team. Refuses to run on anything but a local database whose name ends in
_demo, so it can never reach prod.

  MONGODB_URI=mongodb://localhost:27017/bcc_demo python scripts/seed_demo_tournaments.py
"""
import os
import sys
from datetime import timedelta
from urllib.parse import urlsplit
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from pymongo import MongoClient  # noqa: E402
from werkzeug.security import generate_password_hash  # noqa: E402
from app.indexes import ensure_indexes  # noqa: E402
from app.utils.time_utils import utcnow  # noqa: E402

uri = os.environ.get("MONGODB_URI", "")
parts = urlsplit(uri)
if parts.scheme != "mongodb" or parts.hostname not in ("localhost", "127.0.0.1", "mongo") or not parts.path.endswith("_demo"):
    sys.exit("Refusing: MONGODB_URI must be a local database with a name ending in _demo")

db = MongoClient(uri).get_default_database()
if db.users.count_documents({}):
    sys.exit("Refusing: this database already has people in it")
ensure_indexes(db)
now, pw = utcnow(), generate_password_hash("Demo12345")
CATS = ["extra_power_allrounder"] * 2 + ["extra_power_batsman"] * 2 + ["power"] * 6 + ["power_batsman"] * 2 + ["classic"] * 3
TEAMS = ["Hawks", "Royals", "Lions", "Falcons", "Titans", "Chargers", "Panthers", "Warriors"]
db.users.insert_one({"name": "Demo Admin", "team_code": "ADMIN", "password_hash": pw, "role": "admin", "is_active": True, "created_at": now})
captains = []
for i, team in enumerate(TEAMS):
    captains.append(str(db.users.insert_one({"name": f"{team} Captain", "team_code": f"CAP{i + 1}", "password_hash": pw, "role": "captain",
                    "team_name": team.upper(), "is_active": True, "auction_category": "power", "created_at": now}).inserted_id))
    db.users.insert_many([{"name": f"{team[:-1]} Player {n + 1:02d}", "team_code": f"P{i + 1}{n + 1:02d}", "password_hash": pw, "role": "player",
                           "is_player": True, "is_active": True, "auction_category": CATS[n], "batting_average": 45 - n, "strike_rate": 125 - n,
                           "bowling_average": 18 + n, "economy": 6.5, "created_at": now} for n in range(15)])
masters = [db.teams.insert_one({"key": t.casefold(), "name": t, "created_at": now}).inserted_id for t in TEAMS]
for name, status, age in (("Demo Summer Cup", "finished", 200), ("Demo Winter Cup", "active", 0)):
    tid = db.tournaments.insert_one({"name": name, "season": "2026", "format": "group_knockout", "groups": ["A", "B"], "status": status,
                                     "created_at": now - timedelta(days=age)}).inserted_id
    ids = [db.tournament_teams.insert_one({"tournament_id": tid, "team_id": masters[i], "name": t, "group": "AB"[i % 2],
                                           "captain_id": captains[i], "vice_captain_id": None, "created_at": now}).inserted_id
           for i, t in enumerate(TEAMS)]
    if status == "finished":
        db.tournaments.update_one({"_id": tid}, {"$set": {"stages": [
            {"key": "s1", "name": "Semi-final", "team_ids": [str(x) for x in ids[:4]]},
            {"key": "s2", "name": "Final", "team_ids": [str(x) for x in ids[:2]]}]}})
    else:
        for g in "AB":
            mine = [ids[i] for i in range(8) if "AB"[i % 2] == g]
            for n, (x, y) in enumerate(((0, 1), (2, 3)), 1):
                db.tournament_fixtures.insert_one({"tournament_id": tid, "group": g, "match_number": n, "team1_id": mine[x],
                                                   "team2_id": mine[y], "date": None, "time": None, "venue": None, "result": None, "created_at": now})
print("Done: 2 tournaments, 8 teams, 120 players. Log in as ADMIN / Demo12345 (captains CAP1-CAP8, same password).")
