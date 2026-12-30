from flask import Blueprint, request, jsonify
from flask_jwt_extended import jwt_required
from bson import ObjectId
from datetime import datetime, timedelta
import pytz

from .. import mongo, limiter
from ..utils.auth import get_current_user, captain_required
from ..utils.time_utils import (
    is_voting_window_open, seconds_until_close,
    format_ist, now_ist, suggested_window_for_slot,
    can_revoke_vote, revoke_deadline_for_window, effective_match_date_str, utcnow,
    match_datetime_for_slot, IST,
)
from ..services.weather import get_forecast_for_slot

votes_bp = Blueprint("votes", __name__)

# Kept in sync with admin.py's VOTER_FILTER — a handful of role=="admin"
# accounts are flagged is_player=True so the same login can also vote; this
# is what counts them into the voter total here too.
VOTER_FILTER = {"$or": [{"role": {"$in": ["captain", "player"]}}, {"is_player": True}]}


def _get_active_window(slot_id):
    return mongo.db.voting_windows.find_one({"slot_id": slot_id, "is_active": True})


# Practice/rehearsal slots (e.g. the permanent "Test auction Window for live
# Demo") are marked is_test on the match_slot itself, mirroring how practice
# auctions are marked on the auction doc. Captains and admins still need to
# see them to rehearse the live-auction flow; normal players (real role
# "player", no admin capability) don't need a fake match cluttering their
# real weekend voting list, so it's filtered out for them here alone.
def _visible_slots(user):
    query = {"is_active": {"$ne": False}}
    if user["role"] == "player" and not user.get("is_admin"):
        query["is_test"] = {"$ne": True}
    slots = mongo.db.match_slots.find(query).sort("slot_number", 1)
    return [s for s in slots if s.get("is_test") or not _match_is_over(s)]


MATCH_LENGTH_FALLBACK = timedelta(hours=4)  # when a match has no end_time


def _match_is_over(slot):
    """Home lists only matches still to be played (plus the test match):
    a match drops off once its end time has passed — end_time when set,
    otherwise kickoff + 4h. A slot whose date can't be worked out stays."""
    kickoff = match_datetime_for_slot(slot)
    if not kickoff:
        return False
    end = kickoff + MATCH_LENGTH_FALLBACK
    if slot.get("end_time"):
        try:
            hh, mm = (int(x) for x in slot["end_time"].split(":"))
            local = datetime.strptime(effective_match_date_str(slot), "%Y-%m-%d").replace(hour=hh, minute=mm)
            end = IST.localize(local).astimezone(pytz.utc).replace(tzinfo=None)
        except (ValueError, TypeError, AttributeError):
            pass
    return utcnow() >= end


def _window_info(window, slot=None):
    if not window:
        return {"is_open": False, "not_yet_open": False, "opens_at": None, "closes_at": None, "seconds_remaining": 0,
                "can_revoke": False, "revoke_deadline": None,
                "is_cancelled": False, "cancel_reason": None}
    is_open = is_voting_window_open(window["opens_at"], window["closes_at"])
    info = {
        "is_open": is_open,
        # Scheduled for later (e.g. a fixture saved with a future "voting
        # opens" time) — distinct from closed, so the card can say when it
        # opens instead of "Closed — was open till …".
        "not_yet_open": not is_open and utcnow() < window["opens_at"],
        "opens_at": format_ist(window["opens_at"]),
        "closes_at": format_ist(window["closes_at"]),
        "seconds_remaining": seconds_until_close(window["closes_at"]) if is_open else 0,
        "can_revoke": False,
        "revoke_deadline": None,
        "is_cancelled": bool(window.get("is_cancelled")),
        "cancel_reason": window.get("cancel_reason"),
    }
    if slot:
        info["can_revoke"] = can_revoke_vote(window, slot)
        deadline = revoke_deadline_for_window(window, slot)
        info["revoke_deadline"] = format_ist(deadline) if deadline else None
    return info


def _serialize_slot(slot):
    return {
        "id": str(slot["_id"]),
        "slot_number": slot["slot_number"],
        "day": slot["day"],
        "time_of_day": slot["time_of_day"],
        "match_time": slot.get("match_time", ""),
        "description": slot.get("description", ""),
        "match_date": slot.get("match_date"),
        "resolved_match_date": effective_match_date_str(slot),
        "date_override": slot.get("date_override"),
        "is_adhoc": slot.get("is_adhoc", False),
        "label": f"{slot['day']} {slot.get('match_time', slot['time_of_day'])}",
        "team_a_name": slot.get("team_a_name"),
        "team_b_name": slot.get("team_b_name"),
        "group": slot.get("group"),
    }


# ── Slots ──────────────────────────────────────────────────────────────────────

@votes_bp.route("/slots", methods=["GET"])
@jwt_required()
def get_slots():
    user = get_current_user()
    slots = _visible_slots(user)
    return jsonify([_serialize_slot(s) for s in slots])


# ── Voting window status ───────────────────────────────────────────────────────

@votes_bp.route("/votes/status", methods=["GET"])
@jwt_required()
def voting_status():
    user = get_current_user()
    slots = _visible_slots(user)
    result = []
    for slot in slots:
        window = _get_active_window(str(slot["_id"]))
        result.append({"slot": _serialize_slot(slot), **_window_info(window)})
    return jsonify({"slots": result})


# ── Captain's own votes ────────────────────────────────────────────────────────

@votes_bp.route("/votes/my", methods=["GET"])
@jwt_required()
def my_votes():
    user = get_current_user()
    uid = str(user["_id"])
    slots = _visible_slots(user)
    voters = list(mongo.db.users.find({"is_active": True, **VOTER_FILTER}))
    voter_names = {str(v["_id"]): v["name"] for v in voters}

    result = []
    for slot in slots:
        sid = str(slot["_id"])
        window = _get_active_window(sid)
        vote = None
        # Only revealed once you've cast your own vote for this slot's window —
        # same gating rule as /votes/summary's named attendance.
        available_players = None
        if window:
            slot_votes = list(mongo.db.votes.find({"slot_id": sid, "window_id": str(window["_id"])}))
            vote = next((v for v in slot_votes if v["captain_id"] == uid), None)
            if vote:
                available_players = sorted(
                    voter_names[v["captain_id"]]
                    for v in slot_votes
                    if v["availability"] == "available" and v["captain_id"] in voter_names
                )
        serialized_slot = _serialize_slot(slot)
        serialized_slot["weather"] = get_forecast_for_slot(slot)
        result.append({
            "slot": serialized_slot,
            "availability": vote["availability"] if vote else None,
            "voted_at": format_ist(vote["voted_at"]) if vote else None,
            "available_players": available_players,
            "window": _window_info(window, slot),
        })

    return jsonify({"votes": result})


# ── Submit / update a vote ─────────────────────────────────────────────────────

@votes_bp.route("/votes", methods=["POST"])
@captain_required
@limiter.limit("30 per minute")
def submit_vote():
    user = get_current_user()
    data = request.get_json(silent=True) or {}
    slot_id = data.get("slot_id")
    availability = data.get("availability")

    if not slot_id or availability not in ("available", "not_available", "maybe"):
        return jsonify({"error": "slot_id and valid availability required"}), 400

    slot = mongo.db.match_slots.find_one({"_id": ObjectId(slot_id)})
    if not slot:
        return jsonify({"error": "Slot not found"}), 404
    if slot.get("is_active") is False:
        return jsonify({"error": "This match has been removed"}), 400
    if slot.get("is_test") and user["role"] == "player" and not user.get("is_admin"):
        return jsonify({"error": "This is a practice/rehearsal slot — only captains and admins vote here"}), 403

    window = _get_active_window(slot_id)
    if not window:
        return jsonify({"error": "No active voting window for this match"}), 400
    if not is_voting_window_open(window["opens_at"], window["closes_at"]):
        return jsonify({"error": "Voting window is closed for this match"}), 403

    now = utcnow()
    filter_q = {
        "captain_id": str(user["_id"]),
        "slot_id": slot_id,
        "window_id": str(window["_id"]),
    }
    update_doc = {
        "$set": {"availability": availability, "updated_at": now},
        "$setOnInsert": {"captain_id": str(user["_id"]), "slot_id": slot_id,
                          "window_id": str(window["_id"]), "voted_at": now},
    }
    mongo.db.votes.update_one(filter_q, update_doc, upsert=True)

    return jsonify({"message": "Vote recorded", "slot_id": slot_id, "availability": availability})


# ── Emergency revoke: withdraw a vote after the window has closed ─────────────

@votes_bp.route("/votes/<slot_id>", methods=["DELETE"])
@captain_required
def revoke_vote(slot_id):
    user = get_current_user()
    slot = mongo.db.match_slots.find_one({"_id": ObjectId(slot_id)})
    if not slot:
        return jsonify({"error": "Slot not found"}), 404

    window = _get_active_window(slot_id)
    if not window or not can_revoke_vote(window, slot):
        deadline = format_ist(revoke_deadline_for_window(window, slot)) if window else None
        msg = f"Revoke deadline has passed (was {deadline})" if deadline else "No voting window for this match"
        return jsonify({"error": msg}), 403

    result = mongo.db.votes.delete_one({
        "captain_id": str(user["_id"]),
        "slot_id": slot_id,
        "window_id": str(window["_id"]),
    })
    if result.deleted_count == 0:
        return jsonify({"error": "No vote to revoke"}), 404

    return jsonify({"message": "Vote revoked"})


# ── Bulk: mark captain not available for entire week ──────────────────────────

@votes_bp.route("/votes/not-available-week", methods=["POST"])
@captain_required
def not_available_week():
    user = get_current_user()
    slots = _visible_slots(user)
    now = utcnow()

    updated, skipped = 0, 0
    for slot in slots:
        slot_id = str(slot["_id"])
        window = _get_active_window(slot_id)
        if not window or not is_voting_window_open(window["opens_at"], window["closes_at"]):
            skipped += 1
            continue

        filter_q = {
            "captain_id": str(user["_id"]),
            "slot_id": slot_id,
            "window_id": str(window["_id"]),
        }
        mongo.db.votes.update_one(filter_q, {
            "$set": {"availability": "not_available", "updated_at": now},
            "$setOnInsert": {"captain_id": str(user["_id"]), "slot_id": slot_id,
                             "window_id": str(window["_id"]), "voted_at": now},
        }, upsert=True)
        updated += 1

    if updated == 0:
        return jsonify({"error": "No open voting windows right now"}), 400

    noun = "match" if updated == 1 else "matches"
    return jsonify({"message": f"You're marked as can't play for {updated} {noun}", "updated": updated, "skipped": skipped})


# ── Vote summary — counts for everyone, named attendance once you've voted ────

@votes_bp.route("/attendance/leaderboard", methods=["GET"])
@jwt_required()
def attendance_leaderboard():
    """Read-only attendance leaderboard — viewable by any authenticated
    account, including the read-only viewer role. A public-facing subset of
    admin.py's /admin/attendance: ranked counts only, no settings-mutation,
    no per-match check-in editing (that stays admin/organizer-only there)."""
    voters = list(mongo.db.users.find({"is_active": True, **VOTER_FILTER}))
    counts = {}
    for match in mongo.db.league_matches.find({}, {"attendee_ids": 1}):
        for voter_id in match.get("attendee_ids", []):
            counts[voter_id] = counts.get(voter_id, 0) + 1

    # Ranked by the same per-player attendance the admin Attendance page
    # maintains (matches_present / total_matches, credited from votes) —
    # league_matches is the older record and is nearly empty in practice.
    # attendance_count is kept for older clients.
    me = str(get_current_user()["_id"])
    leaderboard = sorted(
        (
            {
                "name": v["name"],
                "attendance_count": counts.get(str(v["_id"]), 0),
                "knockout_eligible": v.get("knockout_eligible", False),
                "matches_present": v.get("matches_present") or 0,
                "total_matches": v.get("total_matches") or 0,
                "attendance_percentage": v.get("attendance_percentage"),
                "is_me": str(v["_id"]) == me,
            }
            for v in voters
        ),
        key=lambda e: (-(e["attendance_percentage"] or 0), -e["matches_present"], -e["attendance_count"], e["name"]),
    )
    return jsonify({
        "leaderboard": leaderboard,
        "total_matches_organized": mongo.db.league_matches.count_documents({}),
    })


@votes_bp.route("/votes/summary", methods=["GET"])
@jwt_required()
def vote_summary():
    user = get_current_user()
    uid = str(user["_id"])

    slots = _visible_slots(user)
    voters = list(mongo.db.users.find({"is_active": True, **VOTER_FILTER}))
    total_captains = len(voters)
    voter_names = {str(v["_id"]): v["name"] for v in voters}

    summary = []
    for slot in slots:
        sid = str(slot["_id"])
        window = _get_active_window(sid)
        slot_votes = list(mongo.db.votes.find({"slot_id": sid, "window_id": str(window["_id"])})) if window else []
        total_voted = len(slot_votes)

        # Named attendance is only revealed to a player once they've cast
        # their own vote for this slot's window -- otherwise just the counts.
        you_voted = window is not None and any(v["captain_id"] == uid for v in slot_votes)
        named_attendance = None
        if you_voted:
            votes_by_voter = {v["captain_id"]: v["availability"] for v in slot_votes}
            named_attendance = sorted(
                (
                    {"name": voter_names[voter_id], "availability": votes_by_voter.get(voter_id)}
                    for voter_id in voter_names
                ),
                key=lambda a: (a["availability"] is None, a["name"]),
            )

        summary.append({
            "slot": _serialize_slot(slot),
            "window": _window_info(window),
            "counts": {
                "available": sum(1 for v in slot_votes if v["availability"] == "available"),
                "not_available": sum(1 for v in slot_votes if v["availability"] == "not_available"),
                "maybe": sum(1 for v in slot_votes if v["availability"] == "maybe"),
                "no_response": total_captains - total_voted,
            },
            "total_voted": total_voted,
            "total_captains": total_captains,
            "you_voted": you_voted,
            "attendance": named_attendance,
        })

    return jsonify({"summary": summary})
