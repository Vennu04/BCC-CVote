"""Rules shared by the tournament routes: master team list, read-only history,
stages. Stored statuses are draft / active (= Ongoing) / finished (= Completed);
the last two are the names the app has always used, so nothing is migrated."""
from bson import ObjectId
from pymongo.errors import DuplicateKeyError

from .. import mongo
from ..utils.time_utils import utcnow

DRAFT, ONGOING, COMPLETED = "draft", "active", "finished"
FORMATS = ("league", "group_knockout")
# Group (qualifier) matches come first; these are the rounds after them.
DEFAULT_STAGES = ["Quarter-final", "Semi-final", "Final"]


class TournamentError(Exception):
    def __init__(self, message, status=400, **extra):
        super().__init__(message)
        self.status, self.extra = status, extra


def clean_name(raw, what="name", limit=60):
    name = " ".join(str(raw or "").split())
    if not name:
        raise TournamentError(f"Give the {what} a name" if what != "name" else "A name is needed")
    if len(name) > limit:
        raise TournamentError(f"That {what} is too long ({limit} letters at most)")
    return name


def master_team(name):
    """The master-list entry for this team name, created the first time."""
    key = " ".join(name.split()).casefold()
    try:
        return mongo.db.teams.find_one_and_update(
            {"key": key}, {"$setOnInsert": {"key": key, "name": " ".join(name.split()), "created_at": utcnow()}},
            upsert=True, return_document=True)
    except DuplicateKeyError:  # another request created it this instant
        return mongo.db.teams.find_one({"key": key})


def link_master_teams():
    """Give every tournament team its master-list entry. Adds only; safe to run
    any number of times (scripts/migrate_tournaments.py and on first use)."""
    linked = 0
    for t in mongo.db.tournament_teams.find({"team_id": {"$exists": False}}):
        mongo.db.tournament_teams.update_one({"_id": t["_id"]}, {"$set": {"team_id": master_team(t["name"])["_id"]}})
        linked += 1
    return linked


def require_editable(t):
    if t.get("status") == COMPLETED:
        raise TournamentError(f"{t['name']} is completed, so it can only be viewed", 409)


def stages_of(t):
    return t.get("stages") or [{"key": f"s{i + 1}", "name": n, "team_ids": []} for i, n in enumerate(DEFAULT_STAGES)]


def clean_stage_name(raw):
    name = clean_name(raw, "stage", 30)
    if not any(c.isalpha() for c in name):
        raise TournamentError("A stage name needs letters, e.g. Semi-final")
    # Groups are always capitals (A, B); stages never are, so screens can tell
    # "Group A" from "Semi-final" by the name alone.
    return name.title() if name == name.upper() else name[0].upper() + name[1:]


def check_captain(captain_id, tournament_id, exclude_team=None):
    """(captain user or None). A captain leads one team per tournament."""
    if not captain_id:
        return None
    user = mongo.db.users.find_one({"_id": ObjectId(captain_id), "role": "captain", "is_active": True}) \
        if ObjectId.is_valid(captain_id) else None
    if not user:
        raise TournamentError("Pick an active captain")
    query = {"captain_id": str(captain_id), "tournament_id": tournament_id}
    if exclude_team:
        query["_id"] = {"$ne": exclude_team}
    other = mongo.db.tournament_teams.find_one(query)
    if other:
        raise TournamentError(f"{user['name']} is already captain of {other['name']}")
    return user


def check_vice(vice_id, captain_id):
    if not vice_id:
        return
    if vice_id == captain_id:
        raise TournamentError("Captain and vice-captain must be different people")
    if not ObjectId.is_valid(vice_id) or not mongo.db.users.find_one(
            {"_id": ObjectId(vice_id), "is_active": True, "role": {"$in": ["captain", "player"]}}):
        raise TournamentError("Pick an active player as vice-captain")


def insert_teams(docs):
    """All of them or none."""
    if not docs:
        return []
    try:
        return mongo.db.tournament_teams.insert_many(docs).inserted_ids
    except Exception:
        mongo.db.tournament_teams.delete_many({"_id": {"$in": [d["_id"] for d in docs if "_id" in d]}})
        raise
