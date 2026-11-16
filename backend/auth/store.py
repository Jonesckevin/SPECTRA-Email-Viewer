"""SQLite user store: accounts, bcrypt hashes, guests, revocation.

The schema is identical to live-translate / Cross-Canvas-Art-Studio so a
``users.db`` can be moved between the apps in this family.
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import bcrypt

logger = logging.getLogger("auth.store")

_db_path: Path = Path("/data/users.db")
_archive_path: Path = Path("/data/tempuser_archive.db")
_guest_ttl_hours: int = 24
_write_lock = threading.Lock()

_USERNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{3,32}$")
VALID_ROLES = ("user", "admin", "guest")
VALID_STATUSES = ("active", "banned")


def configure(db_path: Path | str, archive_path: Path | str, guest_ttl_hours: int) -> None:
    global _db_path, _archive_path, _guest_ttl_hours
    _db_path = Path(db_path)
    _archive_path = Path(archive_path)
    _guest_ttl_hours = max(1, int(guest_ttl_hours))


def _connect(path: Path | None = None) -> sqlite3.Connection:
    target = Path(path or _db_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(target), timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def _now() -> str:
    return datetime.now(timezone.utc).replace(tzinfo=None).isoformat() + "Z"


def init_db() -> None:
    """Create tables if missing. Safe to call repeatedly."""

    with _write_lock, _connect() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS users (
                user_id       TEXT PRIMARY KEY,
                username      TEXT UNIQUE NOT NULL COLLATE NOCASE,
                email         TEXT,
                password_hash TEXT NOT NULL,
                role          TEXT NOT NULL DEFAULT 'user',
                status        TEXT NOT NULL DEFAULT 'active',
                is_guest      INTEGER NOT NULL DEFAULT 0,
                expires_at    INTEGER,
                token_version INTEGER NOT NULL DEFAULT 0,
                created_at    TEXT NOT NULL,
                updated_at    TEXT NOT NULL
            )
            """
        )
        conn.execute(
            "CREATE TABLE IF NOT EXISTS revoked_tokens (jti TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)"
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS user_settings (
                user_id       TEXT PRIMARY KEY,
                settings_json TEXT NOT NULL,
                updated_at    TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS passkeys (
                cred_id      TEXT PRIMARY KEY,
                user_id      TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
                public_key   TEXT NOT NULL,
                sign_count   INTEGER NOT NULL DEFAULT 0,
                transports   TEXT NOT NULL DEFAULT '[]',
                created_at   TEXT NOT NULL,
                last_used_at TEXT
            )
            """
        )
        columns = [row["name"] for row in conn.execute("PRAGMA table_info(users)")]
        if "token_version" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0")
        conn.commit()
    logger.info("User database ready at %s", _db_path)


# ── validation ───────────────────────────────────────────────────────────────

def validate_username(username: str | None) -> str | None:
    if not isinstance(username, str) or not _USERNAME_RE.match(username or ""):
        return "Username must be 3-32 chars: letters, numbers, dot, underscore, or hyphen"
    return None


def validate_password(password: str | None) -> str | None:
    if not isinstance(password, str) or len(password) < 12:
        return "Password must be at least 12 characters"
    if len(password) > 128:
        return "Password must be at most 128 characters"
    if not re.search(r"[a-z]", password):
        return "Password must include a lowercase letter"
    if not re.search(r"[A-Z]", password):
        return "Password must include an uppercase letter"
    if not re.search(r"[0-9]", password):
        return "Password must include a number"
    return None


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def verify_password(password: str, password_hash: str) -> bool:
    try:
        return bcrypt.checkpw(password.encode("utf-8"), password_hash.encode("utf-8"))
    except (ValueError, TypeError):
        return False


def public_user(row: Any) -> dict | None:
    if row is None:
        return None
    keys = row.keys()
    return {
        "user_id": row["user_id"],
        "username": row["username"],
        "email": row["email"],
        "role": row["role"],
        "status": row["status"],
        "is_guest": bool(row["is_guest"]) if "is_guest" in keys else False,
        "expires_at": row["expires_at"] if "expires_at" in keys else None,
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


# ── queries ──────────────────────────────────────────────────────────────────

def count_users() -> int:
    with _connect() as conn:
        return conn.execute("SELECT COUNT(*) AS n FROM users").fetchone()["n"]


def get_user_by_username(username: str | None):
    if not username:
        return None
    with _connect() as conn:
        return conn.execute(
            "SELECT * FROM users WHERE username = ? COLLATE NOCASE", (username.strip(),)
        ).fetchone()


def get_user_by_id(user_id: str | None):
    if not user_id:
        return None
    with _connect() as conn:
        return conn.execute("SELECT * FROM users WHERE user_id = ?", (user_id,)).fetchone()


def list_users(limit: int = 50, offset: int = 0) -> list[dict]:
    limit = max(1, min(int(limit), 200))
    offset = max(0, int(offset))
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM users ORDER BY created_at DESC LIMIT ? OFFSET ?", (limit, offset)
        ).fetchall()
    return [public_user(r) for r in rows]


# ── mutations ────────────────────────────────────────────────────────────────

def create_user(username: str, password: str, email: str | None = None, role: str | None = None) -> dict:
    username = (username or "").strip()
    for error in (validate_username(username), validate_password(password)):
        if error:
            raise ValueError(error)

    now = _now()
    user_id = str(uuid.uuid4())
    password_hash = hash_password(password)

    with _write_lock, _connect() as conn:
        if role is None:
            existing = conn.execute("SELECT 1 FROM users WHERE is_guest = 0 LIMIT 1").fetchone()
            role = "admin" if existing is None else "user"
        elif role not in VALID_ROLES:
            role = "user"
        try:
            conn.execute(
                "INSERT INTO users (user_id, username, email, password_hash, role, status,"
                " created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
                (user_id, username, (email or "").strip() or None, password_hash, role, "active", now, now),
            )
            conn.commit()
        except sqlite3.IntegrityError as exc:
            raise ValueError("Username already exists") from exc

    logger.info("Created user %s (role=%s)", username, role)
    return {
        "user_id": user_id,
        "username": username,
        "email": (email or "").strip() or None,
        "role": role,
        "status": "active",
        "is_guest": False,
        "created_at": now,
        "updated_at": now,
    }


def authenticate(username: str | None, password: str | None) -> dict | None:
    """Return the public user dict on success. Timing-hardened for unknown users."""

    row = get_user_by_username(username)
    if row is None:
        hash_password("timing~guard~000000")
        return None
    if row["status"] != "active":
        return None
    if not verify_password(password or "", row["password_hash"]):
        return None
    return public_user(row)


def set_role(user_id: str, role: str) -> bool:
    if role not in VALID_ROLES:
        raise ValueError("Invalid role")
    with _write_lock, _connect() as conn:
        cur = conn.execute("UPDATE users SET role = ?, updated_at = ? WHERE user_id = ?", (role, _now(), user_id))
        conn.commit()
    return cur.rowcount > 0


def set_status(user_id: str, status: str) -> bool:
    if status not in VALID_STATUSES:
        raise ValueError("Invalid status")
    with _write_lock, _connect() as conn:
        cur = conn.execute(
            "UPDATE users SET status = ?, updated_at = ? WHERE user_id = ?", (status, _now(), user_id)
        )
        conn.commit()
    if cur.rowcount > 0 and status == "banned":
        bump_token_version(user_id)
    return cur.rowcount > 0


def delete_user(user_id: str) -> bool:
    with _write_lock, _connect() as conn:
        conn.execute("DELETE FROM user_settings WHERE user_id = ?", (user_id,))
        conn.execute("DELETE FROM passkeys WHERE user_id = ?", (user_id,))
        cur = conn.execute("DELETE FROM users WHERE user_id = ?", (user_id,))
        conn.commit()
    return cur.rowcount > 0


def get_token_version(user_id: str | None) -> int:
    if not user_id:
        return 0
    with _connect() as conn:
        row = conn.execute("SELECT token_version FROM users WHERE user_id = ?", (user_id,)).fetchone()
    return int(row["token_version"]) if row else 0


def bump_token_version(user_id: str | None) -> None:
    if not user_id:
        return
    with _write_lock, _connect() as conn:
        conn.execute(
            "UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE user_id = ?",
            (_now(), user_id),
        )
        conn.commit()


def revoke_token(jti: str, expires_at: int | None) -> None:
    if not jti:
        return
    with _write_lock, _connect() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO revoked_tokens (jti, expires_at) VALUES (?, ?)",
            (jti, int(expires_at or 0)),
        )
        conn.commit()


def is_token_revoked(jti: str | None) -> bool:
    if not jti:
        return False
    with _connect() as conn:
        return conn.execute("SELECT 1 FROM revoked_tokens WHERE jti = ?", (jti,)).fetchone() is not None


def cleanup_expired_tokens() -> int:
    with _write_lock, _connect() as conn:
        cur = conn.execute("DELETE FROM revoked_tokens WHERE expires_at < ?", (int(time.time()),))
        conn.commit()
    return cur.rowcount


# ── guests ───────────────────────────────────────────────────────────────────

def create_guest_user() -> dict:
    now_ts = int(time.time())
    expires_ts = now_ts + _guest_ttl_hours * 3600
    now = datetime.now(timezone.utc).isoformat()
    user_id = str(uuid.uuid4())
    display_name = "Guest_" + uuid.uuid4().hex[:8]
    unusable_hash = "!!" + bcrypt.hashpw(uuid.uuid4().bytes, bcrypt.gensalt()).decode("utf-8")

    with _write_lock, _connect() as conn:
        conn.execute(
            "INSERT INTO users (user_id, username, email, password_hash, role, status, is_guest,"
            " expires_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (user_id, display_name, None, unusable_hash, "guest", "active", 1, expires_ts, now, now),
        )
        conn.commit()
    logger.info("Created guest %s (expires %s)", display_name, expires_ts)
    return {
        "user_id": user_id,
        "username": display_name,
        "email": None,
        "role": "guest",
        "status": "active",
        "is_guest": True,
        "expires_at": expires_ts,
        "created_at": now,
        "updated_at": now,
    }


def list_expired_guests() -> list[dict]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM users WHERE is_guest = 1 AND expires_at IS NOT NULL AND expires_at < ?",
            (int(time.time()),),
        ).fetchall()
    return [dict(r) for r in rows]


def archive_and_purge_guests() -> int:
    """Copy expired guest rows to the archive DB, then delete them."""

    expired = list_expired_guests()
    if not expired:
        return 0

    archived_at = datetime.now(timezone.utc).isoformat()
    with _connect(_archive_path) as archive:
        archive.execute(
            """
            CREATE TABLE IF NOT EXISTS archived_guests (
                user_id TEXT PRIMARY KEY, username TEXT, role TEXT, status TEXT,
                is_guest INTEGER, expires_at INTEGER, created_at TEXT, updated_at TEXT,
                archived_at TEXT
            )
            """
        )
        for row in expired:
            archive.execute(
                "INSERT OR REPLACE INTO archived_guests (user_id, username, role, status, is_guest,"
                " expires_at, created_at, updated_at, archived_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (
                    row["user_id"], row["username"], row["role"], row["status"],
                    row["is_guest"], row["expires_at"], row["created_at"],
                    row["updated_at"], archived_at,
                ),
            )
        archive.commit()

    ids = tuple(row["user_id"] for row in expired)
    placeholders = ",".join("?" * len(ids))
    with _write_lock, _connect() as conn:
        conn.execute(f"DELETE FROM user_settings WHERE user_id IN ({placeholders})", ids)
        conn.execute(f"DELETE FROM users WHERE user_id IN ({placeholders})", ids)
        conn.commit()

    logger.info("Archived and purged %d expired guests", len(expired))
    return len(expired)


# ── passkeys ─────────────────────────────────────────────────────────────────

def add_passkey(
    *,
    user_id: str,
    cred_id: str,
    public_key: str,
    sign_count: int = 0,
    transports: list[str] | None = None,
) -> bool:
    """Store a WebAuthn credential (ids/keys are base64url strings)."""

    with _write_lock, _connect() as conn:
        try:
            conn.execute(
                "INSERT INTO passkeys (cred_id, user_id, public_key, sign_count, transports,"
                " created_at, last_used_at) VALUES (?,?,?,?,?,?,NULL)",
                (
                    cred_id,
                    user_id,
                    public_key,
                    int(sign_count or 0),
                    json.dumps(transports or []),
                    _now(),
                ),
            )
            conn.commit()
        except sqlite3.IntegrityError:
            return False
    return True


def get_passkeys(user_id: str | None) -> list[dict]:
    if not user_id:
        return []
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at", (user_id,)
        ).fetchall()
    return [_passkey_dict(row) for row in rows]


def get_passkey(cred_id: str | None):
    if not cred_id:
        return None
    with _connect() as conn:
        return conn.execute("SELECT * FROM passkeys WHERE cred_id = ?", (cred_id,)).fetchone()


def count_passkeys(user_id: str | None) -> int:
    if not user_id:
        return 0
    with _connect() as conn:
        row = conn.execute("SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?", (user_id,)).fetchone()
    return int(row["n"]) if row else 0


def update_passkey_use(cred_id: str, sign_count: int) -> None:
    with _write_lock, _connect() as conn:
        conn.execute(
            "UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE cred_id = ?",
            (int(sign_count or 0), _now(), cred_id),
        )
        conn.commit()


def delete_passkey(user_id: str, cred_id: str) -> bool:
    with _write_lock, _connect() as conn:
        cur = conn.execute("DELETE FROM passkeys WHERE user_id = ? AND cred_id = ?", (user_id, cred_id))
        conn.commit()
    return cur.rowcount > 0


def _passkey_dict(row: Any) -> dict:
    try:
        transports = json.loads(row["transports"] or "[]")
    except (ValueError, TypeError):
        transports = []
    return {
        "cred_id": row["cred_id"],
        "user_id": row["user_id"],
        "sign_count": int(row["sign_count"]),
        "transports": transports,
        "created_at": row["created_at"],
        "last_used_at": row["last_used_at"],
    }


# ── per-user settings ────────────────────────────────────────────────────────

def get_user_settings(user_id: str | None) -> dict | None:
    if not user_id:
        return None
    with _connect() as conn:
        row = conn.execute("SELECT settings_json FROM user_settings WHERE user_id = ?", (user_id,)).fetchone()
    if not row:
        return None
    try:
        return json.loads(row["settings_json"])
    except (ValueError, TypeError):
        return None


def save_user_settings(user_id: str | None, settings: dict) -> bool:
    if not user_id:
        return False
    payload = json.dumps(settings)
    with _write_lock, _connect() as conn:
        conn.execute(
            "INSERT INTO user_settings (user_id, settings_json, updated_at) VALUES (?,?,?)"
            " ON CONFLICT(user_id) DO UPDATE SET settings_json = excluded.settings_json,"
            " updated_at = excluded.updated_at",
            (user_id, payload, _now()),
        )
        conn.commit()
    return True
