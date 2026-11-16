"""Token issuing/verification, rate limiting and the auth use-cases.

Shared by the Flask and FastAPI adapters so both expose identical behaviour.
"""

from __future__ import annotations

import logging
import threading
import time
import uuid
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping

import jwt

from auth import settings as settings_module
from auth import store
from auth.settings import AuthSettings, load_settings

logger = logging.getLogger("auth.service")

COOKIE_NAME = "auth_token"

_login_attempts: dict[str, list[float]] = {}
_register_attempts: dict[str, list[float]] = {}
_rate_lock = threading.Lock()

# Per-request binding so several apps can share one process (tests, multi-app
# dev servers). Adapters set this for the duration of a request.
_request_settings: ContextVar[AuthSettings | None] = ContextVar("auth_settings", default=None)


@dataclass
class AuthError(Exception):
    """Carries an HTTP status + message for the framework adapters."""

    message: str
    status: int = 400
    code: str | None = None


# ── configuration ────────────────────────────────────────────────────────────

def configure(
    *,
    app_name: str,
    users_db: Path | str,
    jwt_issuer: str,
    settings_override: AuthSettings | None = None,
) -> AuthSettings:
    """Initialize the subsystem (idempotent) and return the active settings."""

    cfg = settings_override or load_settings(
        app_name=app_name, users_db=users_db, jwt_issuer=jwt_issuer
    )
    settings_module.set_settings(cfg)
    store.configure(cfg.users_db, cfg.guest_archive_db, cfg.guest_ttl_hours)
    store.init_db()
    if cfg.allow_auth:
        store.cleanup_expired_tokens()
        store.archive_and_purge_guests()
        logger.info(
            "%s auth enabled (registration=%s, require=%s, guest=%s, db=%s)",
            app_name,
            "on" if cfg.registration_enabled else "off",
            "on" if cfg.gate_active else "off",
            "on" if cfg.guest_enabled else "off",
            cfg.users_db,
        )
    return cfg


def current_settings() -> AuthSettings:
    """Active settings for the current request.

    Resolution order: contextvar pushed by the adapter (FastAPI middleware) →
    Flask ``app.extensions`` → module default. This keeps several apps isolated
    inside one process while staying ergonomic for single-app deployments.
    """

    scoped = _request_settings.get()
    if scoped is not None:
        return scoped

    try:
        from flask import current_app, has_app_context

        if has_app_context():
            flask_scoped = current_app.extensions.get("auth_settings")
            if flask_scoped is not None:
                return flask_scoped
    except Exception:  # noqa: BLE001 - Flask not installed/importable
        pass

    cfg = settings_module.settings
    if cfg is None:
        raise RuntimeError("auth.configure() must be called before handling requests")
    return cfg


def bind_settings(cfg: AuthSettings):
    """Bind settings to the current request context (adapter use)."""

    return _request_settings.set(cfg)


def unbind_settings(token) -> None:
    _request_settings.reset(token)


# ── tokens ───────────────────────────────────────────────────────────────────

def create_access_token(user: dict[str, Any]) -> tuple[str, int]:
    cfg = current_settings()
    now = int(time.time())
    payload = {
        "sub": user["user_id"],
        "username": user["username"],
        "role": user["role"],
        "token_version": store.get_token_version(user["user_id"]),
        "iat": now,
        "exp": now + cfg.jwt_ttl_seconds,
        "iss": cfg.jwt_issuer,
        "jti": uuid.uuid4().hex,
        "is_guest": bool(user.get("is_guest")),
    }
    token = jwt.encode(payload, cfg.jwt_secret, algorithm="HS256")
    return token, payload["exp"]


def decode_token(token: str | None) -> dict | None:
    cfg = current_settings()
    if not token or not isinstance(token, str):
        return None
    try:
        claims = jwt.decode(token, cfg.jwt_secret, algorithms=["HS256"], issuer=cfg.jwt_issuer)
    except jwt.ExpiredSignatureError:
        return None
    except jwt.InvalidTokenError:
        return None
    if store.is_token_revoked(claims.get("jti")):
        return None
    row = store.get_user_by_id(claims.get("sub", ""))
    if row is None or row["status"] != "active":
        return None
    if int(row["token_version"]) != int(claims.get("token_version", 0)):
        return None
    return claims


def token_from_request(
    *,
    headers: Mapping[str, str],
    cookies: Mapping[str, str],
    method: str = "GET",
) -> str | None:
    """Bearer header wins; the HttpOnly cookie is accepted for safe methods only.

    The cookie exists so media/SSE/EventSource requests (which cannot set
    headers) still authenticate. State-changing requests must use the Bearer
    header, which removes any CSRF surface.
    """

    auth = headers.get("Authorization", "") or headers.get("authorization", "")
    if auth.startswith("Bearer "):
        return auth[len("Bearer "):].strip() or None
    if method.upper() in {"GET", "HEAD", "OPTIONS"}:
        cookie = cookies.get(COOKIE_NAME)
        if cookie:
            return cookie
    return None


def resolve_user(headers: Mapping[str, str], cookies: Mapping[str, str], method: str = "GET") -> dict | None:
    return decode_token(token_from_request(headers=headers, cookies=cookies, method=method))


# ── rate limiting / client ip ────────────────────────────────────────────────

def client_ip(remote_addr: str | None, forwarded_for: str | None) -> str:
    cfg = current_settings()
    if cfg.trust_proxy and forwarded_for:
        return forwarded_for.split(",")[0].strip() or "-"
    return remote_addr or "-"


def _rate_ok(bucket: dict[str, list[float]], ip: str, maximum: int, window: int) -> bool:
    now = time.time()
    with _rate_lock:
        recent = [t for t in bucket.get(ip, []) if now - t < window]
        bucket[ip] = recent
        return len(recent) < maximum


def login_rate_ok(ip: str) -> bool:
    cfg = current_settings()
    return _rate_ok(_login_attempts, ip, cfg.login_rate_max, cfg.login_rate_window)


def record_login_failure(ip: str) -> None:
    with _rate_lock:
        _login_attempts.setdefault(ip, []).append(time.time())


def reset_login_attempts(ip: str) -> None:
    with _rate_lock:
        _login_attempts.pop(ip, None)


def register_rate_ok(ip: str) -> bool:
    cfg = current_settings()
    return _rate_ok(_register_attempts, ip, cfg.register_rate_max, cfg.register_rate_window)


def record_register_attempt(ip: str) -> None:
    with _rate_lock:
        _register_attempts.setdefault(ip, []).append(time.time())


def reset_rate_limits() -> None:
    """Clear in-memory counters (used by tests and admin tooling)."""

    with _rate_lock:
        _login_attempts.clear()
        _register_attempts.clear()


# ── use-cases ────────────────────────────────────────────────────────────────

def status_payload(user: dict | None) -> dict:
    cfg = current_settings()
    return {
        "auth_enabled": cfg.allow_auth,
        "registration_enabled": cfg.registration_enabled,
        "require_auth": cfg.gate_active,
        "guest_login_enabled": cfg.guest_enabled,
        "passkey_enabled": cfg.passkey_enabled,
        "passkey_required": cfg.require_passkey,
        "app_name": cfg.app_name,
        "user": user,
    }


def register(username: str | None, password: str | None, email: str | None, ip: str) -> dict:
    cfg = current_settings()
    if not cfg.registration_enabled:
        raise AuthError("Registration is disabled", 403)
    if not register_rate_ok(ip):
        raise AuthError("Too many registration attempts, try again later", 429)
    record_register_attempt(ip)
    try:
        user = store.create_user(username or "", password or "", email)
    except ValueError as exc:
        raise AuthError(str(exc), 400) from exc
    token, exp = create_access_token(user)
    return {"token": token, "expires_at": exp, "user": _claims_user(token) or user}


def login(username: str | None, password: str | None, ip: str) -> dict:
    cfg = current_settings()
    if not cfg.allow_auth:
        raise AuthError("Authentication is disabled", 404)
    if not login_rate_ok(ip):
        raise AuthError("Too many failed attempts, try again later", 429)
    user = store.authenticate(username, password)
    if user is None:
        record_login_failure(ip)
        raise AuthError("Invalid username or password", 401)
    if cfg.require_passkey and store.count_passkeys(user["user_id"]) > 0:
        record_login_failure(ip)
        raise AuthError("This account must sign in with a passkey", 401, "passkey_required")
    reset_login_attempts(ip)
    token, exp = create_access_token(user)
    return {"token": token, "expires_at": exp, "user": _claims_user(token) or user}


def guest(ip: str) -> dict:
    cfg = current_settings()
    if not cfg.guest_enabled:
        raise AuthError("Guest login is disabled", 404)
    if not login_rate_ok(ip):
        raise AuthError("Too many guest sessions, try again later", 429)
    user = store.create_guest_user()
    token, exp = create_access_token(user)
    return {"token": token, "expires_at": exp, "user": _claims_user(token) or user}


def logout(claims: dict | None) -> None:
    if claims:
        store.revoke_token(claims.get("jti", ""), claims.get("exp", 0))


def _claims_user(token: str) -> dict | None:
    claims = decode_token(token)
    if not claims:
        return None
    return {
        "user_id": claims["sub"],
        "username": claims["username"],
        "role": claims["role"],
        "is_guest": bool(claims.get("is_guest")),
    }


# ── passkeys (WebAuthn) ──────────────────────────────────────────────────────
#
# Registration is an authenticated action ("add a passkey to my account").
# Sign-in is public and works with or without a username (discoverable
# credentials). Every challenge is single-use and expires in five minutes.

PASSKEY_CHALLENGE_TTL = 300
PASSKEY_MAX_CHALLENGES = 5000

_challenges: dict[str, dict[str, Any]] = {}
_challenge_lock = threading.Lock()


def _webauthn():
    """Import py_webauthn lazily so the module works without the optional dep."""

    try:
        import webauthn
        from webauthn.helpers import options_to_json_dict
    except Exception as exc:  # noqa: BLE001 - optional dependency
        raise AuthError("Passkey support is not installed on this server", 501, "passkey_unavailable") from exc
    return webauthn, options_to_json_dict


def _prune_challenges(now: float) -> None:
    for key, item in list(_challenges.items()):
        if item["expires"] < now:
            _challenges.pop(key, None)


def _new_challenge(kind: str, *, user_id: str | None = None, username: str | None = None) -> tuple[str, bytes]:
    import secrets

    challenge_id = secrets.token_urlsafe(16)
    challenge = secrets.token_bytes(32)
    with _challenge_lock:
        _prune_challenges(time.time())
        if len(_challenges) >= PASSKEY_MAX_CHALLENGES:
            # Keep memory bounded if someone floods the public begin endpoints.
            oldest = min(_challenges, key=lambda key: _challenges[key]["expires"])
            _challenges.pop(oldest, None)
        _challenges[challenge_id] = {
            "kind": kind,
            "user_id": user_id,
            "username": username,
            "challenge": challenge,
            "expires": time.time() + PASSKEY_CHALLENGE_TTL,
        }
    return challenge_id, challenge


def _take_challenge(challenge_id: str | None, kind: str) -> dict | None:
    with _challenge_lock:
        _prune_challenges(time.time())
        item = _challenges.get(challenge_id or "")
        if not item or item["kind"] != kind:
            return None
        return _challenges.pop(challenge_id or "", None)


def _require_passkeys_enabled() -> None:
    if not current_settings().passkey_enabled:
        raise AuthError("Passkey sign-in is disabled", 404)


def _as_user(user: Mapping[str, Any] | None) -> dict:
    """Accept either JWT claims or an account dict."""

    if not user:
        raise AuthError("Authentication required", 401)
    return {
        "user_id": user.get("user_id") or user.get("sub"),
        "username": user.get("username"),
        "role": user.get("role"),
        "is_guest": bool(user.get("is_guest")),
    }



def passkey_register_begin(user: dict, *, rp_id: str, origin: str) -> dict:
    cfg = current_settings()
    _require_passkeys_enabled()
    user = _as_user(user)
    if user["is_guest"] or user["role"] == "guest":
        raise AuthError("Guest sessions cannot register passkeys", 403)

    webauthn, options_to_json_dict = _webauthn()
    from webauthn.helpers import bytes_to_base64url
    from webauthn.helpers.structs import (
        AuthenticatorSelectionCriteria,
        ResidentKeyRequirement,
        UserVerificationRequirement,
    )

    existing = store.get_passkeys(user["user_id"])
    challenge_id, challenge = _new_challenge("register", user_id=user["user_id"])
    options = webauthn.generate_registration_options(
        rp_id=rp_id,
        rp_name=cfg.passkey_rp_name,
        user_id=user["user_id"].encode("utf-8"),
        user_name=user["username"],
        user_display_name=user["username"],
        challenge=challenge,
        authenticator_selection=AuthenticatorSelectionCriteria(
            resident_key=ResidentKeyRequirement.PREFERRED,
            user_verification=UserVerificationRequirement.PREFERRED,
        ),
        exclude_credentials=[
            webauthn.helpers.structs.PublicKeyCredentialDescriptor(
                id=webauthn.helpers.base64url_to_bytes(item["cred_id"])
            )
            for item in existing
        ],
    )
    return {"challenge_id": challenge_id, "publicKey": options_to_json_dict(options)}


def passkey_register_complete(
    user: dict, *, credential: Any, challenge_id: str | None, rp_id: str, origin: str
) -> dict:
    _require_passkeys_enabled()
    from webauthn.helpers import bytes_to_base64url

    webauthn, _ = _webauthn()
    user = _as_user(user)
    item = _take_challenge(challenge_id, "register")
    if not item or item.get("user_id") != user["user_id"]:
        raise AuthError("Passkey challenge expired, please try again", 400, "challenge_expired")
    try:
        verified = webauthn.verify_registration_response(
            credential=credential,
            expected_challenge=item["challenge"],
            expected_rp_id=rp_id,
            expected_origin=origin,
        )
    except Exception as exc:  # noqa: BLE001 - library raises many types
        logger.warning("Passkey registration rejected: %s", exc)
        raise AuthError("Passkey registration failed", 400, "passkey_rejected") from exc

    transports = []
    if isinstance(credential, dict):
        response = credential.get("response") or {}
        if isinstance(response, dict):
            transports = response.get("transports") or []

    stored = store.add_passkey(
        user_id=user["user_id"],
        cred_id=bytes_to_base64url(verified.credential_id),
        public_key=bytes_to_base64url(verified.credential_public_key),
        sign_count=getattr(verified, "sign_count", 0),
        transports=transports,
    )
    if not stored:
        raise AuthError("This passkey is already registered", 409, "passkey_duplicate")
    logger.info("Registered passkey for %s", user["username"])
    return {"ok": True, "passkeys": store.count_passkeys(user["user_id"])}


def passkey_login_begin(username: str | None, *, rp_id: str, origin: str) -> dict:
    _require_passkeys_enabled()
    webauthn, options_to_json_dict = _webauthn()

    allow = None
    user_id = None
    row = store.get_user_by_username(username) if username else None
    if row is not None and row["status"] == "active":
        user_id = row["user_id"]
        creds = store.get_passkeys(user_id)
        if creds:
            allow = [
                webauthn.helpers.structs.PublicKeyCredentialDescriptor(
                    id=webauthn.helpers.base64url_to_bytes(item["cred_id"])
                )
                for item in creds
            ]

    challenge_id, challenge = _new_challenge("login", user_id=user_id, username=username)
    options = webauthn.generate_authentication_options(
        rp_id=rp_id, challenge=challenge, allow_credentials=allow
    )
    return {"challenge_id": challenge_id, "publicKey": options_to_json_dict(options)}


def passkey_login_complete(
    *, credential: Any, challenge_id: str | None, rp_id: str, origin: str, ip: str
) -> dict:
    cfg = current_settings()
    _require_passkeys_enabled()
    from webauthn.helpers import bytes_to_base64url

    webauthn, _ = _webauthn()
    if not login_rate_ok(ip):
        raise AuthError("Too many failed attempts, try again later", 429)
    item = _take_challenge(challenge_id, "login")
    if not item:
        raise AuthError("Passkey challenge expired, please try again", 400, "challenge_expired")

    raw_id = None
    if isinstance(credential, dict):
        raw_id = credential.get("rawId") or credential.get("id")
    cred_id = raw_id if isinstance(raw_id, str) else None
    stored = store.get_passkey(cred_id)
    if stored is None and cred_id:
        # Browsers may echo padded base64; normalise before giving up.
        try:
            stored = store.get_passkey(bytes_to_base64url(webauthn.helpers.base64url_to_bytes(cred_id)))
        except Exception:  # noqa: BLE001 - malformed credential id
            stored = None
    if stored is None or (item.get("user_id") and item["user_id"] != stored["user_id"]):
        record_login_failure(ip)
        raise AuthError("Passkey not recognised", 401, "passkey_unknown")

    row = store.get_user_by_id(stored["user_id"])
    if row is None or row["status"] != "active":
        record_login_failure(ip)
        raise AuthError("Account is not active", 401, "account_inactive")

    try:
        verified = webauthn.verify_authentication_response(
            credential=credential,
            expected_challenge=item["challenge"],
            expected_rp_id=rp_id,
            expected_origin=origin,
            credential_public_key=webauthn.helpers.base64url_to_bytes(stored["public_key"]),
            credential_current_sign_count=int(stored["sign_count"]),
            require_user_verification=cfg.require_passkey,
        )
    except Exception as exc:  # noqa: BLE001 - library raises many types
        logger.warning("Passkey sign-in rejected: %s", exc)
        record_login_failure(ip)
        raise AuthError("Passkey sign-in failed", 401, "passkey_rejected") from exc

    store.update_passkey_use(stored["cred_id"], getattr(verified, "new_sign_count", 0))
    reset_login_attempts(ip)

    user = store.public_user(row)
    token, exp = create_access_token(user)
    return {"token": token, "expires_at": exp, "user": _claims_user(token) or user}


def list_passkeys(user_id: str | None) -> list[dict]:
    return store.get_passkeys(user_id)


def remove_passkey(user_id: str, cred_id: str) -> bool:
    cfg = current_settings()
    if cfg.require_passkey and store.count_passkeys(user_id) <= 1:
        raise AuthError(
            "This account requires a passkey; add another one before removing this", 409
        )
    return store.delete_passkey(user_id, cred_id)


def user_with_passkeys(claims: dict | None) -> dict | None:
    """Claims plus the number of registered passkeys (for the widget menu)."""

    if not claims:
        return None
    info = {
        "user_id": claims["sub"],
        "username": claims["username"],
        "role": claims["role"],
        "is_guest": bool(claims.get("is_guest")),
    }
    if not info["is_guest"]:
        info["passkeys"] = store.count_passkeys(info["user_id"])
    return info

