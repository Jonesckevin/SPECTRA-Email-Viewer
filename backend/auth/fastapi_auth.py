"""FastAPI adapter for the shared account system: router + API gate."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Iterable

from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware

from auth import service, store
from auth.service import COOKIE_NAME, AuthError

logger = logging.getLogger("auth.fastapi")

router = APIRouter()


def _client_ip(request: Request) -> str:
    host = request.client.host if request.client else None
    return service.client_ip(host, request.headers.get("x-forwarded-for"))


def _claims(claims: dict | None) -> dict | None:
    if not claims:
        return None
    return {
        "user_id": claims.get("sub"),
        "username": claims.get("username"),
        "role": claims.get("role"),
        "is_guest": bool(claims.get("is_guest")),
    }


def current_user(request: Request) -> dict | None:
    claims = service.resolve_user(dict(request.headers), request.cookies, request.method)
    return _claims(claims)


def _passkey_context(request: Request) -> tuple[str, str]:
    """rp_id + origin for WebAuthn, honouring reverse proxies and env overrides."""

    cfg = service.current_settings()
    host = (
        request.headers.get("x-forwarded-host")
        or request.headers.get("host")
        or request.url.netloc
    ).split(",")[0].strip()
    proto = (request.headers.get("x-forwarded-proto") or request.url.scheme or "http").split(",")[0].strip()
    origin = cfg.passkey_origin or f"{proto}://{host}"
    rp_id = cfg.passkey_rp_id or host.split(":")[0]
    return rp_id, origin


def _with_token(request: Request, result: dict, status_code: int = 200) -> JSONResponse:
    cfg = service.current_settings()
    response = JSONResponse(result, status_code=status_code)
    response.headers["Cache-Control"] = "no-store"
    response.set_cookie(
        COOKIE_NAME,
        result["token"],
        max_age=cfg.jwt_ttl_seconds,
        httponly=True,
        samesite="lax",
        secure=request.url.scheme == "https",
        path="/",
    )
    return response


def _error(exc: AuthError) -> JSONResponse:
    payload = {"error": exc.message}
    if exc.code:
        payload["code"] = exc.code
    return JSONResponse(payload, status_code=exc.status)


# ── public endpoints ─────────────────────────────────────────────────────────

@router.get("/api/auth/status")
def auth_status(request: Request):
    return service.status_payload(current_user(request))


@router.post("/auth/register")
def auth_register(payload: dict, request: Request):
    try:
        result = service.register(
            payload.get("username"), payload.get("password"), payload.get("email"), _client_ip(request)
        )
    except AuthError as exc:
        return _error(exc)
    return _with_token(request, result, status_code=201)


@router.post("/auth/login")
def auth_login(payload: dict, request: Request):
    try:
        result = service.login(payload.get("username"), payload.get("password"), _client_ip(request))
    except AuthError as exc:
        return _error(exc)
    return _with_token(request, result)


@router.post("/auth/guest")
def auth_guest(request: Request):
    try:
        result = service.guest(_client_ip(request))
    except AuthError as exc:
        return _error(exc)
    return _with_token(request, result, status_code=201)


@router.post("/auth/logout")
def auth_logout(request: Request):
    claims = service.resolve_user(dict(request.headers), request.cookies, "POST")
    service.logout(claims)
    response = JSONResponse({"ok": True})
    response.delete_cookie(COOKIE_NAME, path="/")
    return response


@router.get("/auth/me")
def auth_me(request: Request):
    claims = service.resolve_user(dict(request.headers), request.cookies, request.method)
    user = service.user_with_passkeys(claims)
    if not user:
        return JSONResponse({"user": None}, status_code=401)
    return {"user": user}


# ── passkeys ─────────────────────────────────────────────────────────────────

@router.post("/auth/passkey/register/begin")
def passkey_register_begin(request: Request):
    claims = service.resolve_user(dict(request.headers), request.cookies, "POST")
    if not claims:
        return JSONResponse({"error": "Authentication required"}, status_code=401)
    rp_id, origin = _passkey_context(request)
    try:
        return service.passkey_register_begin(claims, rp_id=rp_id, origin=origin)
    except AuthError as exc:
        return _error(exc)


@router.post("/auth/passkey/register/complete")
def passkey_register_complete(payload: dict, request: Request):
    claims = service.resolve_user(dict(request.headers), request.cookies, "POST")
    if not claims:
        return JSONResponse({"error": "Authentication required"}, status_code=401)
    rp_id, origin = _passkey_context(request)
    try:
        result = service.passkey_register_complete(
            claims,
            credential=payload.get("credential"),
            challenge_id=payload.get("challenge_id"),
            rp_id=rp_id,
            origin=origin,
        )
    except AuthError as exc:
        return _error(exc)
    return JSONResponse(result, status_code=201)


@router.post("/auth/passkey/login/begin")
def passkey_login_begin(request: Request, payload: dict | None = None):
    rp_id, origin = _passkey_context(request)
    try:
        return service.passkey_login_begin((payload or {}).get("username"), rp_id=rp_id, origin=origin)
    except AuthError as exc:
        return _error(exc)


@router.post("/auth/passkey/login/complete")
def passkey_login_complete(payload: dict, request: Request):
    rp_id, origin = _passkey_context(request)
    try:
        result = service.passkey_login_complete(
            credential=payload.get("credential"),
            challenge_id=payload.get("challenge_id"),
            rp_id=rp_id,
            origin=origin,
            ip=_client_ip(request),
        )
    except AuthError as exc:
        return _error(exc)
    return _with_token(request, result)


@router.get("/auth/passkeys")
def passkey_list(request: Request):
    claims = service.resolve_user(dict(request.headers), request.cookies, request.method)
    if not claims:
        return JSONResponse({"error": "Authentication required"}, status_code=401)
    items = service.list_passkeys(claims.get("sub"))
    return {
        "passkeys": [
            {
                "id": item["cred_id"][:12],
                "created_at": item["created_at"],
                "last_used_at": item["last_used_at"],
            }
            for item in items
        ]
    }


@router.delete("/auth/passkeys/{cred_id}")
def passkey_delete(cred_id: str, request: Request):
    claims = service.resolve_user(dict(request.headers), request.cookies, "DELETE")
    if not claims:
        return JSONResponse({"error": "Authentication required"}, status_code=401)
    try:
        removed = service.remove_passkey(claims.get("sub", ""), cred_id)
    except AuthError as exc:
        return _error(exc)
    if not removed:
        return JSONResponse({"error": "Passkey not found"}, status_code=404)
    return {"ok": True}


# ── admin ────────────────────────────────────────────────────────────────────

def _require_admin(request: Request) -> AuthError | None:
    user = current_user(request)
    if not user:
        return AuthError("Authentication required", 401)
    if user.get("role") != "admin":
        return AuthError("Administrator access required", 403)
    return None


@router.get("/api/auth/users")
def auth_users(request: Request, limit: int = 50, offset: int = 0):
    denied = _require_admin(request)
    if denied:
        return _error(denied)
    return {"users": store.list_users(limit=limit, offset=offset), "total": store.count_users()}


@router.post("/api/auth/users/{user_id}/role")
def auth_set_role(user_id: str, payload: dict, request: Request):
    denied = _require_admin(request)
    if denied:
        return _error(denied)
    try:
        store.set_role(user_id, (payload or {}).get("role", ""))
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    return {"ok": True}


@router.post("/api/auth/users/{user_id}/status")
def auth_set_status(user_id: str, payload: dict, request: Request):
    denied = _require_admin(request)
    if denied:
        return _error(denied)
    try:
        store.set_status(user_id, (payload or {}).get("status", ""))
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    return {"ok": True}


@router.delete("/api/auth/users/{user_id}")
def auth_delete_user(user_id: str, request: Request):
    denied = _require_admin(request)
    if denied:
        return _error(denied)
    if not store.delete_user(user_id):
        return JSONResponse({"error": "User not found"}, status_code=404)
    return {"ok": True}


# ── gate ─────────────────────────────────────────────────────────────────────

class AuthGateMiddleware(BaseHTTPMiddleware):
    """Reject anonymous ``/api/*`` calls when REQUIRE_AUTH is on.

    HTML pages are still served so the client-side gate can render; public
    health/config endpoints stay readable so the shell can boot.
    """

    def __init__(self, app, public_prefixes: Iterable[str] = (), public_paths: Iterable[str] = ()):
        super().__init__(app)
        self.public_prefixes = tuple(public_prefixes)
        self.public_paths = set(public_paths)

    async def dispatch(self, request: Request, call_next):
        cfg = getattr(request.app.state, "auth_settings", None) or service.current_settings()
        token = service.bind_settings(cfg)
        try:
            path = request.url.path
            if (
                not cfg.gate_active
                or request.method == "OPTIONS"
                or path in self.public_paths
                or path.startswith(self.public_prefixes)
                or not path.startswith("/api/")
            ):
                return await call_next(request)

            if service.resolve_user(dict(request.headers), request.cookies, request.method) is None:
                return JSONResponse({"error": "Authentication required"}, status_code=401)
            return await call_next(request)
        finally:
            service.unbind_settings(token)


def init_auth(
    app,
    *,
    app_name: str,
    users_db: Path | str,
    public_paths: Iterable[str] = (),
    public_api_paths: Iterable[str] = (),
    settings_override=None,
) -> None:
    """Configure the subsystem, mount the routes and install the gate."""

    cfg = service.configure(
        app_name=app_name,
        users_db=users_db,
        jwt_issuer=f"{app_name.lower().replace(' ', '-')}.v1",
        settings_override=settings_override,
    )
    app.state.auth_settings = cfg
    app.include_router(router)

    public_prefixes = ("/health", "/static/", "/favicon", "/manifest.json", "/sw.js", *public_paths)
    public = {"/api/auth/status", *public_api_paths}
    app.add_middleware(AuthGateMiddleware, public_prefixes=public_prefixes, public_paths=public)

    logger.info("Auth routes registered on %s (db=%s)", app_name, cfg.users_db)
