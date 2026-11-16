"""Shared auth package wiring for SPECTRA: gate, guest, accounts, admin."""

from __future__ import annotations

import pytest

GOOD_PASSWORD = "Sup3rSecretPass"


@pytest.fixture()
def gated_client(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from auth import service as auth_service
    from auth.fastapi_auth import init_auth
    from auth.settings import load_settings

    monkeypatch.setenv("REQUIRE_AUTH", "true")
    monkeypatch.setenv("ALLOW_AUTH", "true")
    monkeypatch.setenv("ALLOW_USER_REGISTRATION", "true")
    monkeypatch.setenv("ALLOW_GUEST_LOGIN", "true")
    monkeypatch.setenv("SECRETS", "test-secret-for-jwt-signing-0123456789")
    auth_service.reset_rate_limits()

    settings = load_settings(app_name="SPECTRA", users_db=tmp_path / "users.db", jwt_issuer="spectra.test")
    assert settings.gate_active

    app = FastAPI()

    @app.get("/api/emails")
    def emails():
        return {"emails": []}

    @app.get("/api/health")
    def health():
        return {"status": "ok"}

    init_auth(
        app,
        app_name="SPECTRA",
        users_db=tmp_path / "users.db",
        public_api_paths={"/api/health"},
        settings_override=settings,
    )
    return TestClient(app)


def test_status_defaults_and_gate(gated_client):
    status = gated_client.get("/api/auth/status").json()
    assert status["auth_enabled"] is True
    assert status["registration_enabled"] is True
    assert status["guest_login_enabled"] is True
    assert status["require_auth"] is True

    assert gated_client.get("/api/emails").status_code == 401
    assert gated_client.get("/api/health").status_code == 200


def test_guest_login_opens_the_gate(gated_client):
    response = gated_client.post("/auth/guest")
    assert response.status_code == 201
    token = response.json()["token"]
    assert response.json()["user"]["role"] == "guest"

    allowed = gated_client.get("/api/emails", headers={"Authorization": f"Bearer {token}"})
    assert allowed.status_code == 200


def test_register_first_account_becomes_admin(gated_client):
    created = gated_client.post("/auth/register", json={"username": "kevin", "password": GOOD_PASSWORD})
    assert created.status_code == 201
    assert created.json()["user"]["role"] == "admin"


def test_logout_revokes_token(gated_client):
    token = gated_client.post("/auth/guest").json()["token"]
    headers = {"Authorization": f"Bearer {token}"}
    assert gated_client.post("/auth/logout", headers=headers).status_code == 200
    assert gated_client.get("/api/emails", headers=headers).status_code == 401


def test_app_module_is_gated(tmp_path, monkeypatch):
    """The real backend gates its API but keeps health and the shell public."""

    pytest.importorskip("magic", reason="python-magic needs the libmagic library", exc_type=ImportError)
    pytest.importorskip("extract_msg", exc_type=ImportError)

    monkeypatch.setenv("USERS_DB", str(tmp_path / "users.db"))
    monkeypatch.setenv("REQUIRE_AUTH", "true")
    monkeypatch.setenv("SECRET_KEY", "test-secret-for-jwt-signing-0123456789")

    from fastapi.testclient import TestClient

    from app.main import app as spectra_app

    client = TestClient(spectra_app)
    assert client.get("/api/auth/status").json()["require_auth"] is True
    assert client.get("/api/health").status_code == 200
    assert client.get("/api/emails?page=1").status_code == 401

# ── passkeys ─────────────────────────────────────────────────────────────────

class _FakeVerified:
    credential_id = b"credential-id-bytes"
    credential_public_key = b"public-key-bytes"
    sign_count = 0
    new_sign_count = 1


@pytest.fixture()
def pk_client(tmp_path, monkeypatch):
    """Gated app with a stubbed WebAuthn verifier (no real authenticator here)."""

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from auth import service as auth_service
    from auth.fastapi_auth import init_auth
    from auth.settings import load_settings

    monkeypatch.setenv("REQUIRE_AUTH", "true")
    monkeypatch.setenv("SECRETS", "test-secret-for-jwt-signing-0123456789")
    monkeypatch.setenv("ALLOW_PASSKEYS", "true")
    monkeypatch.setenv("REQUIRE_PASSKEY", "true")
    auth_service.reset_rate_limits()

    settings = load_settings(app_name="Passkey App", users_db=tmp_path / "users.db", jwt_issuer="pk.v1")
    assert settings.passkey_enabled and settings.require_passkey

    app = FastAPI()
    init_auth(app, app_name="Passkey App", users_db=tmp_path / "users.db", settings_override=settings)

    import webauthn

    monkeypatch.setattr(
        webauthn,
        "verify_registration_response",
        lambda **kwargs: _FakeVerified(),
    )
    monkeypatch.setattr(
        webauthn,
        "verify_authentication_response",
        lambda **kwargs: _FakeVerified(),
    )
    return TestClient(app)


def test_passkey_status_flags(pk_client):
    status = pk_client.get("/api/auth/status").json()
    assert status["passkey_enabled"] is True
    assert status["passkey_required"] is True


def test_passkey_registration_and_sign_in(pk_client):
    account = pk_client.post(
        "/auth/register", json={"username": "pkuser", "password": GOOD_PASSWORD}
    ).json()
    headers = {"Authorization": f"Bearer {account['token']}"}

    begin = pk_client.post("/auth/passkey/register/begin", headers=headers)
    assert begin.status_code == 200
    started = begin.json()
    assert started["publicKey"]["rp"]["id"] == "testserver"
    assert started["publicKey"]["challenge"]

    credential = {"id": "cred", "rawId": "cred", "response": {}}
    complete = pk_client.post(
        "/auth/passkey/register/complete",
        headers=headers,
        json={"challenge_id": started["challenge_id"], "credential": credential},
    )
    assert complete.status_code == 201
    assert complete.json()["passkeys"] == 1
    assert pk_client.get("/auth/me", headers=headers).json()["user"]["passkeys"] == 1

    replay = pk_client.post(
        "/auth/passkey/register/complete",
        headers=headers,
        json={"challenge_id": started["challenge_id"], "credential": credential},
    )
    assert replay.status_code == 400
    assert replay.json()["code"] == "challenge_expired"

    denied = pk_client.post("/auth/login", json={"username": "pkuser", "password": GOOD_PASSWORD})
    assert denied.status_code == 401
    assert denied.json()["code"] == "passkey_required"

    login_begin = pk_client.post("/auth/passkey/login/begin", json={"username": "pkuser"})
    assert login_begin.status_code == 200
    started_login = login_begin.json()
    assert started_login["publicKey"]["allowCredentials"]

    from webauthn.helpers import bytes_to_base64url

    cred_id = bytes_to_base64url(_FakeVerified.credential_id)
    signed_in = pk_client.post(
        "/auth/passkey/login/complete",
        json={"challenge_id": started_login["challenge_id"], "credential": {"id": cred_id, "rawId": cred_id}},
    )
    assert signed_in.status_code == 200
    assert signed_in.json()["user"]["username"] == "pkuser"


def test_unknown_passkey_is_rejected(pk_client):
    pk_client.post("/auth/register", json={"username": "nobody", "password": GOOD_PASSWORD})
    started = pk_client.post("/auth/passkey/login/begin", json={}).json()
    response = pk_client.post(
        "/auth/passkey/login/complete",
        json={"challenge_id": started["challenge_id"], "credential": {"id": "nope", "rawId": "nope"}},
    )
    assert response.status_code == 401
    assert response.json()["code"] == "passkey_unknown"


def test_guests_cannot_register_passkeys(gated_client):
    guest = gated_client.post("/auth/guest").json()
    headers = {"Authorization": f"Bearer {guest['token']}"}
    assert gated_client.post("/auth/passkey/register/begin", headers=headers).status_code == 403