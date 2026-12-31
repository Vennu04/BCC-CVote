"""Reading two team lists pasted from WhatsApp, and matching names to players.

parse_teams(text) understands the format admins already post:

    Team A :Nirup Ninjas
    Jersey: Orange 🍊
    1. Praveen Reddy
    2. Shoyab
    Team B: Nanda Unbearable Squard
    Jersey: Blue 💙
    1. Sadanand

and the app's own "Copy for WhatsApp" result (*Team A — NAME*, Captain: X).
Emojis, *bold* markers, extra spaces, blank lines, "Team A :Name" /
"Team A: Name" / "Team A - Name", "(c)" after a name and teams of different
sizes are all fine. Nothing here touches the database.
"""
import difflib
import re
import unicodedata

TEAM_RE = re.compile(r"^team\s*(?:[a-d1-4]\b)?\s*[:\-–—]*\s*(?P<name>.*)$", re.I)
JERSEY_RE = re.compile(r"^(?:jersey|jersy|jersery|kit|colou?r|dress)\s*(?:colou?r)?\s*[:\-–—]*\s*(?P<value>.*)$", re.I)
CAPTAIN_RE = re.compile(r"^(?:captain|capt|c)\s*[:\-–—]+\s*(?P<name>.+)$", re.I)
NUMBER_RE = re.compile(r"^\s*(?:\d{1,2}\s*[.)\-:]+|\d{1,2}\s+|[•\-–*]+)\s*")
CAPTAIN_MARK_RE = re.compile(r"\((?:c|capt|captain)\)|\bcaptain\b", re.I)
TAG_RE = re.compile(r"\((?:wk|vc|v\.c\.?|w\.k\.?)\)", re.I)


def _is_emoji_or_symbol(ch):
    cat = unicodedata.category(ch)
    return cat in ("So", "Sk", "Cs", "Co", "Cn", "Cf", "Cc") or ch in "\ufe0f\ufe0e\u20e3"


def strip_emoji(text):
    """Drop emojis, symbols and WhatsApp formatting characters, keep letters,
    digits, spaces and the punctuation names use (. ' -)."""
    out = []
    for ch in text or "":
        if _is_emoji_or_symbol(ch) or ch in "*_~`":
            out.append(" ")
        else:
            out.append(ch)
    return " ".join("".join(out).split())


def clean_jersey(text):
    """Keep what the admin typed (an emoji is part of how teams name their
    colour on WhatsApp), minus formatting characters and extra spaces."""
    return " ".join((text or "").replace("*", " ").replace("_", " ").split()).strip(" :-")


def normalise(name):
    """How names are compared: case and extra spaces ignored."""
    return " ".join((name or "").split()).casefold()


def parse_teams(text):
    """{"teams": [{"label", "name", "jersey", "players": [{"line", "name", "captain"}]}],
    "errors": [...], "warnings": [...]} — errors stop the import."""
    teams, warnings, errors = [], [], []
    current = None
    for number, raw in enumerate((text or "").splitlines(), 1):
        line = strip_emoji(raw).strip()
        if not line:
            continue
        team = TEAM_RE.match(line)
        if team and not NUMBER_RE.match(line):
            label = line.split(":")[0].split("-")[0].split("—")[0].split("–")[0].strip().title()
            current = {"label": label, "name": team.group("name").strip(" :-–—"), "jersey": "", "players": []}
            teams.append(current)
            continue
        if current is None:
            warnings.append(f"Line {number} is above the first team and was skipped: “{line}”")
            continue
        jersey = JERSEY_RE.match(line)
        if jersey:
            # Read the colour from the raw line so its emoji (🍊, 💙) is kept.
            current["jersey"] = clean_jersey(raw.split(":", 1)[1] if ":" in raw else jersey.group("value"))
            continue
        captain = CAPTAIN_RE.match(line)
        body = captain.group("name") if captain else NUMBER_RE.sub("", line)
        is_captain = bool(captain) or bool(CAPTAIN_MARK_RE.search(body))
        name = " ".join(TAG_RE.sub(" ", CAPTAIN_MARK_RE.sub(" ", body)).split()).strip(" .,-–—")
        if not name:
            continue
        current["players"].append({"line": number, "name": name, "captain": is_captain})

    if len(teams) != 2:
        errors.append(f"Found {len(teams)} team{'s' if len(teams) != 1 else ''} — paste exactly two, each starting with “Team A :” / “Team B :”")
    for t in teams:
        if not t["name"]:
            errors.append(f"{t['label']} has no name — write it after the colon, like “{t['label']} : Nirup Ninjas”")
        if not t["players"]:
            errors.append(f"{t['label'] or 'A team'} has no players")
        if sum(p["captain"] for p in t["players"]) > 1:
            errors.append(f"{t['name'] or t['label']} has more than one captain marked")
    errors += duplicate_errors([[p["name"] for p in t["players"]] for t in teams],
                               [t["name"] or t["label"] for t in teams])
    return {"teams": teams, "errors": errors, "warnings": warnings}


def duplicate_errors(name_lists, team_names, key=normalise):
    """A person listed twice in one team, or in both teams."""
    errors, seen = [], {}
    for ti, names in enumerate(name_lists):
        for name in names:
            k = key(name)
            if not k:
                continue
            if k in seen:
                where = team_names[ti] if seen[k] == ti else f"both {team_names[seen[k]]} and {team_names[ti]}"
                errors.append(f"{name} is listed twice ({where})")
            else:
                seen[k] = ti
    return errors


# ---- matching pasted names to people in the app ----

def _squash(name):
    return re.sub(r"[^a-z0-9]", "", normalise(name))


def similarity(a, b):
    """0..1. Spaces and dots don't count ("Ram Prasad" ~ "Ramprasad"), a short
    name that starts a longer one scores high ("Phani" ~ "Phanikumar")."""
    sa, sb = _squash(a), _squash(b)
    if not sa or not sb:
        return 0.0
    if sa == sb:
        return 0.97
    score = difflib.SequenceMatcher(None, sa, sb).ratio()
    short, long_ = sorted((sa, sb), key=len)
    if len(short) >= 3 and long_.startswith(short):
        score = max(score, 0.9)
    ta, tb = normalise(a).split(), normalise(b).split()
    if ta and tb and ta[0] == tb[0] and len(ta[0]) >= 4:
        score = max(score, 0.8)
    return score


POSSIBLE_AT = 0.78


def match_name(name, people):
    """people: [{"id", "name", "team_code", ...}]. Returns
    {"status": "matched"|"possible"|"new", "user_id", "candidates": [...]}.
    Only an exact name (case and extra spaces ignored) that belongs to exactly
    one person is matched; anything else needs the admin to choose."""
    key = normalise(name)
    exact = [p for p in people if normalise(p["name"]) == key]
    if len(exact) == 1:
        return {"status": "matched", "user_id": exact[0]["id"], "candidates": [exact[0]]}
    scored = []
    for p in people:
        s = 1.0 if p in exact else similarity(name, p["name"])
        if _squash(name) and _squash(name) == _squash(p.get("team_code") or ""):
            s = max(s, 0.85)
        if s >= POSSIBLE_AT:
            scored.append((s, p))
    scored.sort(key=lambda sp: (-sp[0], sp[1]["name"]))
    candidates = [p for _, p in scored[:5]]
    if candidates:
        return {"status": "possible", "user_id": None, "candidates": candidates}
    return {"status": "new", "user_id": None, "candidates": []}


def team_name_score(a, b):
    sa, sb = _squash(a), _squash(b)
    if not sa or not sb:
        return 0.0
    if sa == sb:
        return 1.0
    return difflib.SequenceMatcher(None, sa, sb).ratio()


def pair_teams(pasted_names, fixture_teams):
    """Which fixture team each pasted team is: [(team or None), (team or None)].
    Picks the pairing with the higher total name similarity; with no
    fixture teams both are None."""
    if len(fixture_teams) != 2 or len(pasted_names) != 2:
        return [None] * len(pasted_names)
    t1, t2 = fixture_teams
    straight = team_name_score(pasted_names[0], t1["name"]) + team_name_score(pasted_names[1], t2["name"])
    crossed = team_name_score(pasted_names[0], t2["name"]) + team_name_score(pasted_names[1], t1["name"])
    return [t2, t1] if crossed > straight else [t1, t2]
