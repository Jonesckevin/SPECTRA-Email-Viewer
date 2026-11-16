"""Environment-driven policy for the auth subsystem.

Matches the live-translate / Cross-Canvas-Art-Studio defaults, which the apps in
this family share:

    ALLOW_AUTH              true   master switch for the whole subsystem
    ALLOW_USER_REGISTRATION true   self-service account creation
    ALLOW_GUEST_LOGIN       true   one-click anonymous sessions
    REQUIRE_AUTH            true   gate functional API routes behind a token
                                   (guests satisfy it, so access stays easy)
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from pathlib import Path

logger = logging.getLogger("auth.settings")


def _flag(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _int(name: str, default: int, minimum: int = 1) -> int:
    try:
        return max(minimum, int(os.environ.get(name, "").strip() or default))
    except ValueError:
        return default


@dataclass(frozen=True)
class AuthSettings:
    app_name: str
    users_db: Path
    guest_archive_db: Path

    allow_auth: bool
    allow_registration: bool
    allow_guest: bool
    require_auth: bool

    jwt_secret: str
    jwt_issuer: str
    jwt_ttl_seconds: int

    guest_ttl_hours: int
    login_rate_max: int
    login_rate_window: int
    register_rate_max: int
    register_rate_window: int
    trust_proxy: bool

    # Passkeys / WebAuthn. Optional for users by default; REQUIRE_PASSKEY turns
    # a registered passkey into a second factor and refuses password-only logins.
    allow_passkeys: bool
    require_passkey: bool
    passkey_rp_id: str | None
    passkey_rp_name: str
    passkey_origin: str | None

    @property
    def registration_enabled(self) -> bool:
        return self.allow_auth and self.allow_registration

    @property
    def guest_enabled(self) -> bool:
        return self.allow_auth and self.allow_guest

    @property
    def gate_active(self) -> bool:
        return self.allow_auth and self.require_auth

    @property
    def passkey_enabled(self) -> bool:
        return self.allow_auth and self.allow_passkeys


def load_settings(
    *,
    app_name: str,
    users_db: Path | str,
    jwt_issuer: str,
    default_users_db: Path | str | None = None,
) -> AuthSettings:
    """Build settings from the environment for a specific application."""

    default_db = Path(os.environ.get("USERS_DB", "").strip() or (default_users_db or users_db))
    archive = Path(
        os.environ.get("GUEST_ARCHIVE_DB", "").strip() or default_db.with_name("tempuser_archive.db")
    )

    secret = (os.environ.get("SECRETS", "") or os.environ.get("SECRET_KEY", "")).strip()
    if not secret:
        import secrets as _secrets

        secret = _secrets.token_hex(32)
        logger.warning(
            "No SECRETS/SECRET_KEY set: using an ephemeral signing key. Tokens and "
            "passkey challenges stop working after a restart."
        )
    elif len(secret) < 32:
        logger.warning("SECRETS/SECRET_KEY is shorter than 32 characters; use a longer random value.")

    return AuthSettings(
        app_name=app_name,
        users_db=default_db,
        guest_archive_db=archive,
        allow_auth=_flag("ALLOW_AUTH", True),
        allow_registration=_flag("ALLOW_USER_REGISTRATION", _flag("ALLOW_REGISTRATION", True)),
        allow_guest=_flag("ALLOW_GUEST_LOGIN", True),
        require_auth=_flag("REQUIRE_AUTH", True),
        jwt_secret=secret,
        jwt_issuer=jwt_issuer,
        jwt_ttl_seconds=_int("JWT_TTL_SECONDS", 24 * 3600),
        guest_ttl_hours=_int("GUEST_TTL_HOURS", 24),
        login_rate_max=_int("LOGIN_RATE_MAX", 5),
        login_rate_window=_int("LOGIN_RATE_WINDOW", 900),
        register_rate_max=_int("REGISTER_RATE_MAX", 3),
        register_rate_window=_int("REGISTER_RATE_WINDOW", 3600),
        trust_proxy=_flag("TRUST_PROXY", False),
        allow_passkeys=_flag("ALLOW_PASSKEYS", True),
        require_passkey=_flag("REQUIRE_PASSKEY", _flag("REQUIRE_2FA", False)),
        passkey_rp_id=(os.environ.get("PASSKEY_RP_ID", "").strip() or None),
        passkey_rp_name=(os.environ.get("PASSKEY_RP_NAME", "").strip() or app_name),
        passkey_origin=(os.environ.get("PASSKEY_ORIGIN", "").strip() or None),
    )


# Populated by ``auth.service.configure`` during start-up.
settings: AuthSettings | None = None


def set_settings(value: AuthSettings) -> AuthSettings:
    global settings
    settings = value
    return value


# Module-level flags for code that imports them directly (resolved at import).
ALLOW_AUTH = _flag("ALLOW_AUTH", True)
ALLOW_REGISTRATION = _flag("ALLOW_USER_REGISTRATION", _flag("ALLOW_REGISTRATION", True))
ALLOW_GUEST = _flag("ALLOW_GUEST_LOGIN", True)
REQUIRE_AUTH = ALLOW_AUTH and _flag("REQUIRE_AUTH", True)
JWT_TTL_SECONDS = _int("JWT_TTL_SECONDS", 24 * 3600)
GUEST_TTL_HOURS = _int("GUEST_TTL_HOURS", 24)
