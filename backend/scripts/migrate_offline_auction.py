"""Migration for offline auctions, auto player credentials, auction
permission and team jersey colours. Backward compatible: it only adds things.

  python scripts/migrate_offline_auction.py status
  python scripts/migrate_offline_auction.py up        # apply (safe to run again)
  python scripts/migrate_offline_auction.py down      # roll back

What "up" does
  * creates the match_teams collection and its indexes (one team sheet per
    match: unique window_id). The app also creates these at start-up
    (app/indexes.py), so running this first is optional but makes the step
    explicit.
  * nothing else: every new field is optional and read with a default —
      voting_windows.auction_mode / offline_*   absent = normal live auction
      users.can_run_auctions                    absent = allowed (all current admins keep it)
      tournament_teams.jersey                   absent = no colour
      attendance_credits.source                 absent = marked on the Attendance page
    so no existing document is rewritten.

What "down" does (only things this feature added; existing data untouched)
  * renames match_teams to match_teams_rollback_<UTC time>, so saved team
    sheets are kept, not deleted;
  * removes the offline marks from voting windows (auction_mode, offline_*);
  * removes can_run_auctions from users and jersey from tournament teams;
  * attendance is left exactly as it is: attendance already credited from an
    offline team sheet stays credited (taking it away would change players'
    attendance %). Use the app's "Undo" on each offline match BEFORE rolling
    back if that attendance should go too.
  It prints what it will change and asks for confirmation (or pass --yes).

MONGODB_URI is read from the environment (the backend loads it from Secrets
Manager in prod — run this inside the backend container there).
"""
import os
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from pymongo import MongoClient  # noqa: E402

OFFLINE_FIELDS = ["auction_mode", "offline_reason", "offline_by", "offline_by_name", "offline_at", "offline_teams_saved_at"]


def database():
    uri = os.environ.get("MONGODB_URI") or os.environ.get("MONGO_URI")
    if not uri:
        try:  # inside the backend container the app knows how to find it
            from app import create_app, mongo
            app = create_app()
            ctx = app.app_context()
            ctx.push()
            return mongo.db
        except Exception as e:  # pragma: no cover
            sys.exit(f"Set MONGODB_URI ({e})")
    return MongoClient(uri).get_default_database()


def status(db):
    return {
        "match_teams documents": db.match_teams.count_documents({}) if "match_teams" in db.list_collection_names() else "no collection",
        "matches marked offline": db.voting_windows.count_documents({"auction_mode": "offline"}),
        "admins with auctions switched off": db.users.count_documents({"can_run_auctions": False}),
        "teams with a jersey colour": db.tournament_teams.count_documents({"jersey": {"$exists": True}}),
        "attendance from offline team sheets": db.attendance_credits.count_documents({"source": "offline_teams"}),
    }


def up(db):
    db.match_teams.create_index("window_id", unique=True)
    db.match_teams.create_index("slot_id")
    print("up: match_teams indexes in place (window_id unique, slot_id). No existing documents changed.")


def down(db, assume_yes=False):
    print("down will change:")
    for k, v in status(db).items():
        print(f"  {k}: {v}")
    if not assume_yes and input("Type ROLLBACK to continue: ").strip() != "ROLLBACK":
        sys.exit("Cancelled — nothing changed")
    if "match_teams" in db.list_collection_names():
        target = "match_teams_rollback_" + datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
        db.match_teams.rename(target)
        print(f"  match_teams kept as {target}")
    r = db.voting_windows.update_many({"auction_mode": {"$exists": True}}, {"$unset": {f: "" for f in OFFLINE_FIELDS}})
    print(f"  offline marks removed from {r.modified_count} matches")
    r = db.users.update_many({"can_run_auctions": {"$exists": True}}, {"$unset": {"can_run_auctions": ""}})
    print(f"  auction permission removed from {r.modified_count} admins (everyone back to allowed)")
    r = db.tournament_teams.update_many({"jersey": {"$exists": True}}, {"$unset": {"jersey": ""}})
    print(f"  jersey colour removed from {r.modified_count} teams")
    print("down: done. Attendance was not changed.")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    db = database()
    if cmd == "up":
        up(db)
    elif cmd == "down":
        down(db, assume_yes="--yes" in sys.argv)
    elif cmd == "status":
        for k, v in status(db).items():
            print(f"{k}: {v}")
    else:
        sys.exit(__doc__)
