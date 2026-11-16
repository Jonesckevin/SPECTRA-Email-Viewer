"""Shared account/login system.

Mirrors the auth stack used by live-translate and Cross-Canvas-Art-Studio:

* SQLite user store (bcrypt password hashes, guest accounts, token revocation)
* stateless HS256 JWTs with a per-user ``token_version`` for instant revocation
* ``/auth/login|register|guest|logout|me`` endpoints plus an admin user API
* a drop-in front-end widget (``static/js/auth-widget.js``)

House defaults: accounts are **allowed** and guests are **enabled**.
``REQUIRE_AUTH`` additionally gates functional API routes behind a token; because
guest login is on, a visitor can always get in with one click.
"""

from auth.service import configure, status_payload  # noqa: F401
from auth.settings import (  # noqa: F401
    ALLOW_AUTH,
    ALLOW_GUEST,
    ALLOW_REGISTRATION,
    GUEST_TTL_HOURS,
    JWT_TTL_SECONDS,
    REQUIRE_AUTH,
)
