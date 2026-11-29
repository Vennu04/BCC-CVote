"""Links every tournament team to the master team list. Adds only — nothing is
changed or removed — and is safe to run again. Shows what it would do unless
you add --apply.

  python scripts/migrate_tournaments.py [--apply]
"""
import os
import sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import create_app, mongo  # noqa: E402
from app.services.tournaments import link_master_teams  # noqa: E402

with create_app(os.environ.get("FLASK_ENV", "development")).app_context():
    todo = list(mongo.db.tournament_teams.find({"team_id": {"$exists": False}}, {"name": 1}))
    print(f"{len(todo)} team(s) to link: {', '.join(t['name'] for t in todo) or '-'}")
    if "--apply" in sys.argv:
        print(f"Linked {link_master_teams()}. Master list now has {mongo.db.teams.count_documents({})} team(s).")
    else:
        print("Nothing changed. Add --apply to do it.")
