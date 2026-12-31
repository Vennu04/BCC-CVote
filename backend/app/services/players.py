"""Creating player accounts with an automatic login code and password.

One place for it, so "Add player" on People, the quick add at the ground and
the offline team import all make accounts the same way:

* the code follows the existing format — the first five letters/digits of the
  name in capitals, then 2, 3, … if it's taken (MAHES, MAHES2, …);
* the password is random and only its hash is stored. The plain password is
  handed back once, for the admin to copy, and must never be logged.
"""
from pymongo.errors import DuplicateKeyError
from werkzeug.security import generate_password_hash

from .. import mongo
from ..utils.passwords import generate_temp_password
from ..utils.time_utils import utcnow


def code_base(name):
    return "".join(ch for ch in (name or "").upper() if ch.isascii() and ch.isalnum())[:5] or "PLYR"


def free_player_code(name, taken=(), session=None):
    """The first unused code for this name. `taken` holds codes already
    promised in the same batch (an import creating several players at once)."""
    base = code_base(name)
    code, n = base, 2
    while code in taken or mongo.db.users.find_one({"team_code": code}, {"_id": 1}, session=session):
        code, n = f"{base}{n}", n + 1
    return code


def new_password():
    return generate_temp_password(8)


def create_player(name, *, category=None, team_code=None, password=None, created_by=None,
                  session=None, taken=(), extra=None):
    """Insert one player and return (doc, plain_password). A code that is
    taken at insert time (two admins adding the same name at once) just moves
    on to the next free one, so the caller never sees a clash unless it asked
    for that exact code."""
    name = " ".join((name or "").split())
    plain = password or new_password()
    wanted = (team_code or "").strip().upper()
    for _ in range(20):
        code = wanted or free_player_code(name, taken, session=session)
        doc = {
            "name": name,
            "team_code": code,
            "password_hash": generate_password_hash(plain),
            "role": "player",
            "is_player": True,
            **({"auction_category": category} if category else {}),
            "is_active": True,
            "must_change_password": True,
            "created_at": utcnow(),
            **({"created_by": str(created_by)} if created_by else {}),
            **(extra or {}),
        }
        try:
            doc["_id"] = mongo.db.users.insert_one(doc, session=session).inserted_id
            return doc, plain
        except DuplicateKeyError:
            # Inside a transaction a failed write aborts it, so don't retry there.
            if wanted or session is not None:
                raise
            taken = set(taken) | {code}
    raise RuntimeError("Couldn't find a free player code")  # pragma: no cover
