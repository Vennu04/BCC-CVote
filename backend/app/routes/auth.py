from flask import Blueprint, request, jsonify, current_app
from flask_jwt_extended import create_access_token, jwt_required, get_jwt_identity
from flask_limiter.util import get_remote_address
from werkzeug.security import check_password_hash, generate_password_hash
from .. import mongo, limiter
from ..utils.auth import can_run_auctions, get_current_user
from ..utils.passwords import validate_password

auth_bp = Blueprint("auth", __name__)


def _team_code_rate_limit_key():
    # Keyed on the account being attacked, not the caller's IP — see the note
    # by the Limiter definition in app/__init__.py. Falls back to remote
    # address only for a malformed request with no team_code at all, so that
    # case still counts against *something* rather than bypassing the limit.
    data = request.get_json(silent=True) or {}
    team_code = (data.get("team_code") or "").strip().upper()
    return team_code or get_remote_address()


def _user_summary(user):
    summary = {
        "id": str(user["_id"]),
        "name": user["name"],
        "team_code": user["team_code"],
        "role": user["role"],
        "is_player": True if user["role"] == "captain" else user.get("is_player", False),
        # Grants admin capability to a captain/player without changing their
        # primary role — they keep their own login and voting ability, and
        # still land on their own dashboard by default; the Admin nav links
        # just become reachable too (see admin_required).
        "is_admin": user.get("is_admin", False),
        "must_change_password": user.get("must_change_password", False),
        "can_run_auctions": can_run_auctions(user),
    }
    if user["role"] == "captain":
        summary.update({
            "team_name": user.get("team_name", ""),
            "matches_scheduled": user.get("matches_scheduled", 0),
            "matches_played": user.get("matches_played", 0),
            "tournament_status": user.get("tournament_status", "not_played"),
        })
    return summary


@auth_bp.route("/login", methods=["POST"])
@limiter.limit("10 per 5 minutes", key_func=_team_code_rate_limit_key)
def login():
    data = request.get_json(silent=True) or {}
    team_code = (data.get("team_code") or "").strip().upper()
    password = data.get("password") or ""
    device_id = (data.get("device_id") or "").strip()

    if not team_code or not password:
        return jsonify({"error": "team_code and password are required"}), 400

    user = mongo.db.users.find_one({"team_code": team_code, "is_active": True})
    if not user or not check_password_hash(user["password_hash"], password):
        return jsonify({"error": "Invalid team code or password"}), 401

    # Device lock only applies to captains/players — admin needs to be able to
    # manage the app from any device. First login for an account registers
    # whatever device it's on; every later login must match, or be rejected —
    # ask admin for a reset (e.g. after getting a new phone) rather than a
    # silent bypass.
    if user["role"] != "admin" and device_id:
        if current_app.config.get("DEVICE_LOCK_ENABLED", True):
            bound_device = user.get("device_id")
            if bound_device and bound_device != device_id:
                return jsonify({
                    "error": "This account is already registered to another device. "
                             "Ask your admin to reset device access if you've switched phones."
                }), 403
            if not bound_device:
                mongo.db.users.update_one({"_id": user["_id"]}, {"$set": {"device_id": device_id}})
        else:
            # Enforcement is temporarily off (e.g. players testing across
            # multiple devices) — still keep device_id current, unconditionally
            # rather than only-if-unset, so whichever device someone's actively
            # using when this gets flipped back on isn't the one that suddenly
            # gets locked out.
            mongo.db.users.update_one({"_id": user["_id"]}, {"$set": {"device_id": device_id}})

    token = create_access_token(
        identity=str(user["_id"]),
        additional_claims={"token_version": user.get("token_version", 0)},
    )
    return jsonify({
        "access_token": token,
        "user": _user_summary(user),
    })


@auth_bp.route("/change-password", methods=["POST"])
@jwt_required()
def change_password():
    user = get_current_user()
    if not user:
        return jsonify({"error": "User not found"}), 404

    data = request.get_json(silent=True) or {}
    current_password = data.get("current_password") or ""
    new_password = data.get("new_password") or ""

    if not check_password_hash(user["password_hash"], current_password):
        return jsonify({"error": "Current password is incorrect"}), 401
    password_error = validate_password(new_password)
    if password_error:
        return jsonify({"error": password_error}), 400
    if check_password_hash(user["password_hash"], new_password):
        return jsonify({"error": "New password must be different from your current password"}), 400

    new_version = user.get("token_version", 0) + 1
    mongo.db.users.update_one(
        {"_id": user["_id"]},
        {"$set": {"password_hash": generate_password_hash(new_password), "must_change_password": False},
         "$inc": {"token_version": 1}},
    )
    # Bumping token_version invalidates every token issued before this moment —
    # including the one that authenticated *this* request. Issue a fresh one
    # so the user who just proved they know the new password stays logged in
    # seamlessly; only other lingering sessions/devices get logged out.
    new_token = create_access_token(
        identity=str(user["_id"]),
        additional_claims={"token_version": new_version},
    )
    return jsonify({"message": "Password updated", "access_token": new_token})


@auth_bp.route("/reset-password", methods=["POST"])
@limiter.limit("10 per 5 minutes", key_func=_team_code_rate_limit_key)
def reset_password_public():
    """Same self-service 'change password with current password' flow as
    /change-password, just reachable straight from the login screen without
    needing a valid session first — for a captain/player who remembers their
    current password but isn't (or can't get) logged in. Admin accounts are
    excluded, and a wrong team_code gets the exact same error as a wrong
    password so this can't be used to probe which codes are real."""
    data = request.get_json(silent=True) or {}
    team_code = (data.get("team_code") or "").strip().upper()
    current_password = data.get("current_password") or ""
    new_password = data.get("new_password") or ""

    generic_error = ("Team code or current password is incorrect", 401)

    user = mongo.db.users.find_one({"team_code": team_code, "is_active": True})
    if not user or user["role"] == "admin" or not check_password_hash(user["password_hash"], current_password):
        msg, status = generic_error
        return jsonify({"error": msg}), status

    password_error = validate_password(new_password)
    if password_error:
        return jsonify({"error": password_error}), 400
    if check_password_hash(user["password_hash"], new_password):
        return jsonify({"error": "New password must be different from your current password"}), 400

    mongo.db.users.update_one(
        {"_id": user["_id"]},
        {"$set": {"password_hash": generate_password_hash(new_password), "must_change_password": False},
         "$inc": {"token_version": 1}},
    )
    return jsonify({"message": "Password updated — sign in with your new password"})


@auth_bp.route("/me", methods=["GET"])
@jwt_required()
def me():
    user = get_current_user()
    if not user:
        return jsonify({"error": "User not found"}), 404
    return jsonify(_user_summary(user))


@auth_bp.route("/logout", methods=["POST"])
@jwt_required()
def logout():
    # JWT is stateless; client discards token. Future: add blocklist here.
    return jsonify({"message": "Logged out successfully"})
