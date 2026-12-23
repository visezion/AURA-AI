"""Personal access tokens (PATs) for external AI agents and the MCP server.

A PAT is created by a signed-in user for ONE workspace. It acts as that user, but never with
more than the token's role cap, never with scopes it was not issued with, and only while the
user's CURRENT membership still allows it (see ``authorization.restrict_for_token``). The raw
token is shown once; only an HMAC-SHA256 digest is stored.

Format: ``aura_pat_<32 hex token id>_<43 char url-safe secret>`` (the prefix is intended for
secret scanners). Verification is a single indexed lookup by id plus a constant-time digest
compare, so it is cheap enough for every request.

Route policy: a PAT may only reach the allow-listed workspace API routes below (default deny).
Platform administration, tenant administration, members, billing, AI keys, emergency stop and
token management itself are never reachable with a token.
"""

import hashlib
import hmac
import json
import logging
import re
import secrets as pysecrets
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

from fastapi import HTTPException, Request
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import current_token_id, write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import (
    ROLE_RANK,
    AuthorizationDeniedError,
    Permission,
    authorize_membership,
)
from app.core.cache import get_cache
from app.core.config import Settings
from app.core.middleware import client_ip
from app.core.ratelimit import consume, route_class
from app.core.secrets import SecretStoreError, wrapper_from_settings
from app.core.tenancy import tenant_transaction
from app.models import MembershipRole

logger = logging.getLogger("aura.access_tokens")

TOKEN_PREFIX = "aura_pat_"  # noqa: S105 - public prefix, not a secret
TOKEN_PATTERN = re.compile(r"^aura_pat_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$")
HMAC_PURPOSE = "access-token-v1"
DEFAULT_EXPIRY_DAYS = 30
MAX_EXPIRY_DAYS = 365
MAX_ACTIVE_PER_USER = 25
TOKEN_ROLES = ("viewer", "operator", "admin")  # owner tokens are never issued

# ---- scopes ---------------------------------------------------------------------------------
SCOPE_READ = "workspace:read"
SCOPE_KNOWLEDGE_READ = "knowledge:read"
READ_SCOPES = frozenset({SCOPE_READ, SCOPE_KNOWLEDGE_READ})
WRITE_SCOPES = frozenset(
    {
        "knowledge:write",
        "research:run",
        "content:write",
        "content:approve",
        "campaigns:write",
        "publish:schedule",
    }
)
ALL_SCOPES = READ_SCOPES | WRITE_SCOPES
# Read + draft + research. Approving and publishing must be granted explicitly.
DEFAULT_SCOPES = (SCOPE_READ, "content:write", "research:run")


class AccessTokenError(Exception):
    def __init__(self, code: str, status: int = 409) -> None:
        self.code = code
        self.status = status
        super().__init__(code)


# ---- crypto ---------------------------------------------------------------------------------
def new_token() -> tuple[UUID, str, str]:
    """Return ``(token_id, secret, raw_token)``."""
    token_id = uuid4()
    secret = pysecrets.token_urlsafe(32)
    return token_id, secret, f"{TOKEN_PREFIX}{token_id.hex}_{secret}"


def parse_token(raw: str) -> tuple[UUID, str] | None:
    match = TOKEN_PATTERN.match(raw)
    if match is None:
        return None
    return UUID(match.group(1)), match.group(2)


def hash_secret(key_id: str, token_id: UUID, secret: str) -> bytes:
    key = wrapper_from_settings().derive_subkey(key_id, HMAC_PURPOSE)
    return hmac.new(key, f"{token_id.hex}:{secret}".encode(), hashlib.sha256).digest()


def verify_secret(key_id: str, token_id: UUID, secret: str, expected: bytes) -> bool:
    try:
        digest = hash_secret(key_id, token_id, secret)
    except SecretStoreError:
        return False
    return hmac.compare_digest(digest, bytes(expected))


def validate_scopes(role: str, scopes: list[str] | tuple[str, ...]) -> tuple[str, ...]:
    unique = tuple(dict.fromkeys(scopes))
    if not unique or any(scope not in ALL_SCOPES for scope in unique):
        raise AccessTokenError("invalid_scope", 422)
    if role == "viewer" and any(scope in WRITE_SCOPES for scope in unique):
        raise AccessTokenError("scope_exceeds_role", 422)
    return unique


def intersect_role(user_role: MembershipRole, token_role: str) -> MembershipRole:
    cap = MembershipRole(token_role)
    return user_role if ROLE_RANK[user_role] <= ROLE_RANK[cap] else cap


# ---- route policy ---------------------------------------------------------------------------
_U = r"[0-9a-fA-F-]{36}"
_WORKSPACE_PATH = re.compile(
    rf"^/api/v1/tenants/(?P<tenant>{_U})/workspaces/(?P<workspace>{_U})/(?P<rest>.+)$"
)
_READ = (SCOPE_READ,)
_KNOWLEDGE = (SCOPE_KNOWLEDGE_READ, SCOPE_READ)
_RULES: tuple[tuple[str, str, tuple[str, ...]], ...] = (
    ("GET", r"products", _READ),
    ("GET", rf"products/{_U}", _READ),
    ("GET", rf"products/{_U}/knowledge/sources", _KNOWLEDGE),
    ("POST", rf"products/{_U}/knowledge/search", _KNOWLEDGE),
    ("POST", rf"products/{_U}/knowledge/sources", ("knowledge:write",)),
    ("GET", rf"products/{_U}/research/runs", _READ),
    ("GET", rf"products/{_U}/research/runs/{_U}", _READ),
    ("GET", rf"products/{_U}/research/(findings|keywords)", _READ),
    ("GET", rf"products/{_U}/competitors", _READ),
    ("POST", rf"products/{_U}/research/runs", ("research:run",)),
    ("POST", rf"products/{_U}/content/(generate|external-draft)", ("content:write",)),
    ("GET", r"agent-runs", _READ),
    ("GET", rf"agent-runs/{_U}", _READ),
    ("GET", r"content", _READ),
    ("GET", rf"content/{_U}", _READ),
    ("PATCH", rf"content/{_U}", ("content:write",)),
    ("POST", rf"content/{_U}/submit", ("content:write",)),
    ("POST", rf"content/{_U}/approve", ("content:approve",)),
    ("GET", r"campaigns", _READ),
    ("GET", rf"campaigns/{_U}(/plan|/performance)?", _READ),
    ("POST", r"campaigns", ("campaigns:write",)),
    ("POST", rf"campaigns/{_U}/strategy", ("campaigns:write",)),
    ("GET", r"(publications|channels)", _READ),
    ("POST", r"publications", ("publish:schedule",)),
    ("GET", r"analytics/(insights|sites|links)", _READ),
    ("GET", rf"analytics/sites/{_U}/summary", _READ),
    ("GET", rf"analytics/links/{_U}/stats", _READ),
)
_COMPILED = tuple((m, re.compile(f"^{p}$"), s) for m, p, s in _RULES)


def route_policy(method: str, path: str) -> tuple[UUID, UUID, tuple[str, ...]] | None:
    """Return ``(tenant, workspace, accepted scopes)`` for an allow-listed route, else None."""
    matched = _WORKSPACE_PATH.match(path)
    if matched is None:
        return None
    rest = matched.group("rest")
    for rule_method, pattern, scopes in _COMPILED:
        if rule_method == method.upper() and pattern.match(rest):
            try:
                return UUID(matched.group("tenant")), UUID(matched.group("workspace")), scopes
            except ValueError:
                return None
    return None


# ---- request authentication ---------------------------------------------------------------
@dataclass(frozen=True)
class _Resolved:
    id: UUID
    tenant_id: UUID
    workspace_id: UUID
    user_id: UUID
    issuer: str
    subject: str
    user_active: bool
    name: str
    role: str
    scopes: tuple[str, ...]
    key_id: str
    token_hash: bytes
    expires_at: datetime
    revoked_at: datetime | None


_LAST_TOUCH: dict[UUID, float] = {}
TOUCH_INTERVAL_SECONDS = 60.0


def _unauthorized(code: str = "invalid_access_token") -> HTTPException:
    return HTTPException(401, detail={"code": code}, headers={"WWW-Authenticate": "Bearer"})


async def _resolve(session: AsyncSession, token_id: UUID) -> _Resolved | None:
    async with session.begin():
        await session.execute(text("SET LOCAL ROLE aura_runtime"))
        row = (
            await session.execute(text("SELECT * FROM resolve_access_token(:id)"), {"id": token_id})
        ).one_or_none()
    if row is None:
        return None
    scopes = row.scopes if isinstance(row.scopes, list) else []
    return _Resolved(
        id=row.id, tenant_id=row.tenant_id, workspace_id=row.workspace_id, user_id=row.user_id,
        issuer=row.issuer, subject=row.subject, user_active=bool(row.user_active), name=row.name,
        role=row.role, scopes=tuple(str(s) for s in scopes), key_id=row.key_id,
        token_hash=bytes(row.token_hash), expires_at=row.expires_at, revoked_at=row.revoked_at,
    )  # fmt: skip


async def _touch(session: AsyncSession, token_id: UUID, ip: str) -> None:
    now = time.monotonic()
    last = _LAST_TOUCH.get(token_id)
    if last is not None and now - last < TOUCH_INTERVAL_SECONDS:
        return
    if len(_LAST_TOUCH) > 10_000:
        _LAST_TOUCH.clear()
    _LAST_TOUCH[token_id] = now
    try:
        async with session.begin():
            await session.execute(text("SET LOCAL ROLE aura_runtime"))
            await session.execute(
                text("SELECT touch_access_token(:id, :ip)"), {"id": token_id, "ip": ip}
            )
    except Exception:  # noqa: BLE001 - usage tracking must never fail a request
        logger.warning("access_token.touch_failed", extra={"token_id": str(token_id)})


async def _audit_denied(session: AsyncSession, token: _Resolved, reason: str) -> None:
    try:
        async with tenant_transaction(session, token.tenant_id, token.workspace_id):
            marker = current_token_id.set(token.id)
            try:
                await write_audit_event(
                    session,
                    tenant_id=token.tenant_id,
                    workspace_id=token.workspace_id,
                    actor_user_id=token.user_id,
                    action=f"access_token.denied.{reason}",
                    resource_type="access_token",
                    resource_id=token.id,
                    idempotency_key=f"denied:{uuid4()}",
                )
            finally:
                current_token_id.reset(marker)
    except Exception:  # noqa: BLE001 - never turn an audit failure into a bypass or a 500
        logger.warning("access_token.denial_audit_failed", extra={"token_id": str(token.id)})


async def authenticate_access_token(
    raw: str,
    request: Request,
    session: AsyncSession,
    settings: Settings,
    *,
    enforce_route: bool = True,
    rate_limit: bool = True,
) -> IdentityPrincipal:
    """Verify a PAT and return a principal that is capped to the token's workspace and scopes."""
    parsed = parse_token(raw)
    if parsed is None:
        raise _unauthorized()
    token_id, secret = parsed
    token = await _resolve(session, token_id)
    if token is None or not verify_secret(token.key_id, token_id, secret, token.token_hash):
        raise _unauthorized()
    if token.revoked_at is not None:
        await _audit_denied(session, token, "revoked")
        raise _unauthorized("access_token_revoked")
    if token.expires_at <= datetime.now(UTC):
        await _audit_denied(session, token, "expired")
        raise _unauthorized("access_token_expired")
    if not token.user_active:
        await _audit_denied(session, token, "user_inactive")
        raise _unauthorized()

    if rate_limit and settings.rate_limit_enabled:
        klass = route_class(request.method, request.url.path)
        decision = await consume(
            get_cache(), settings, f"pat-{token_id.hex}", klass, request.method
        )
        if not decision.allowed:
            raise HTTPException(
                503 if decision.degraded else 429,
                detail={"code": "rate_limit_unavailable" if decision.degraded else "rate_limited"},
                headers={"Retry-After": str(max(1, decision.retry_after_seconds))},
            )

    if enforce_route:
        policy = route_policy(request.method, request.url.path)
        if policy is None or (policy[0], policy[1]) != (token.tenant_id, token.workspace_id):
            await _audit_denied(session, token, "route")
            raise HTTPException(403, detail={"code": "token_route_denied"})
        if not any(scope in token.scopes for scope in policy[2]):
            await _audit_denied(session, token, "scope")
            raise HTTPException(
                403, detail={"code": "token_scope_denied", "required": list(policy[2])}
            )

    ip = client_ip(request.scope, trust_forwarded_for=settings.rate_limit_trust_forwarded_for)
    await _touch(session, token_id, ip)
    current_token_id.set(token_id)
    return IdentityPrincipal(
        subject=token.subject,
        issuer=token.issuer,
        audience="aura-access-token",
        token_id=token_id,
        token_name=token.name,
        token_role=token.role,
        token_scopes=token.scopes,
        token_tenant_id=token.tenant_id,
        token_workspace_id=token.workspace_id,
    )


# ---- management (browser session only) -----------------------------------------------------
def _status(row: Any) -> str:
    if row.revoked_at is not None:
        return "revoked"
    return "expired" if row.expires_at <= datetime.now(UTC) else "active"


def _view(row: Any, user_id: UUID) -> dict[str, Any]:
    scopes = row.scopes if isinstance(row.scopes, list) else []
    return {
        "id": row.id,
        "name": row.name,
        "role": row.role,
        "scopes": scopes,
        "status": _status(row),
        "expires_at": row.expires_at,
        "created_at": row.created_at,
        "last_used_at": row.last_used_at,
        "last_used_ip": row.last_used_ip,
        "last_client_name": row.last_client_name,
        "last_client_version": row.last_client_version,
        "last_client_at": row.last_client_at,
        "revoked_at": row.revoked_at,
        "created_by_me": row.created_by_user_id == user_id,
    }


_COLUMNS = (
    "id, name, role, scopes, expires_at, created_at, last_used_at, last_used_ip, revoked_at, "
    "created_by_user_id, last_client_name, last_client_version, last_client_at"
)


def _require_human(identity: IdentityPrincipal) -> None:
    if identity.token_id is not None:
        raise AuthorizationDeniedError


async def create_access_token(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    name: str,
    role: str,
    scopes: list[str],
    expires_in_days: int,
) -> dict[str, Any]:
    _require_human(identity)
    if role not in TOKEN_ROLES:
        raise AccessTokenError("invalid_role", 422)
    if not 1 <= expires_in_days <= MAX_EXPIRY_DAYS:
        raise AccessTokenError("invalid_expiry", 422)
    granted = validate_scopes(role, scopes)
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    if ROLE_RANK[MembershipRole(role)] > ROLE_RANK[auth.role]:
        raise AccessTokenError("role_exceeds_membership", 403)
    try:
        key_id = wrapper_from_settings().active_key_id
    except SecretStoreError as exc:
        raise AccessTokenError("secret_store_unavailable", 503) from exc
    token_id, secret, raw = new_token()
    digest = hash_secret(key_id, token_id, secret)
    expires_at = datetime.now(UTC) + timedelta(days=expires_in_days)
    async with tenant_transaction(session, tenant_id, workspace_id):
        active = (
            await session.execute(
                text(
                    "SELECT count(*) FROM access_tokens WHERE tenant_id = :t AND workspace_id = :w "
                    "AND created_by_user_id = :u AND revoked_at IS NULL AND expires_at > now()"
                ),
                {"t": tenant_id, "w": workspace_id, "u": auth.user_id},
            )
        ).scalar_one()
        if active >= MAX_ACTIVE_PER_USER:
            raise AccessTokenError("token_limit_reached", 409)
        row = (
            await session.execute(
                text(
                    "INSERT INTO access_tokens (id, tenant_id, workspace_id, created_by_user_id, "  # noqa: S608
                    "name, role, scopes, key_id, token_hash, expires_at) VALUES (:id, :t, :w, :u, "
                    ":name, :role, CAST(:scopes AS jsonb), :key, :hash, :exp) "
                    f"RETURNING {_COLUMNS}"
                ),
                {
                    "id": token_id,
                    "t": tenant_id,
                    "w": workspace_id,
                    "u": auth.user_id,
                    "name": name,
                    "role": role,
                    "scopes": _json(granted),
                    "key": key_id,
                    "hash": digest,
                    "exp": expires_at,
                },
            )  # fmt: skip
        ).one()
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=auth.user_id,
            action="access_token.created",
            resource_type="access_token",
            resource_id=token_id,
            idempotency_key=f"access-token-create:{token_id}",
        )
    return {**_view(row, auth.user_id), "token": raw}


def _json(values: tuple[str, ...]) -> str:
    return json.dumps(list(values))


async def list_access_tokens(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID, workspace_id: UUID
) -> list[dict[str, Any]]:
    _require_human(identity)
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    see_all = ROLE_RANK[auth.role] >= ROLE_RANK[MembershipRole.ADMIN]
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    f"SELECT {_COLUMNS} FROM access_tokens WHERE tenant_id = :t "  # noqa: S608
                    "AND workspace_id = :w AND (:all OR created_by_user_id = :u) "
                    "ORDER BY created_at DESC, id DESC LIMIT 200"
                ),
                {"t": tenant_id, "w": workspace_id, "u": auth.user_id, "all": see_all},
            )
        ).all()
    return [_view(row, auth.user_id) for row in rows]


async def revoke_access_token(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    token_id: UUID,
) -> None:
    _require_human(identity)
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    see_all = ROLE_RANK[auth.role] >= ROLE_RANK[MembershipRole.ADMIN]
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    "SELECT created_by_user_id, revoked_at FROM access_tokens WHERE id = :id "
                    "AND tenant_id = :t AND workspace_id = :w FOR UPDATE"
                ),
                {"id": token_id, "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
        if row is None or (not see_all and row.created_by_user_id != auth.user_id):
            raise AccessTokenError("token_not_found", 404)
        if row.revoked_at is None:
            await session.execute(
                text(
                    "UPDATE access_tokens SET revoked_at = now(), revoked_by_user_id = :u "
                    "WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                ),
                {"u": auth.user_id, "id": token_id, "t": tenant_id, "w": workspace_id},
            )
            await write_audit_event(
                session,
                tenant_id=tenant_id,
                workspace_id=workspace_id,
                actor_user_id=auth.user_id,
                action="access_token.revoked",
                resource_type="access_token",
                resource_id=token_id,
                idempotency_key=f"access-token-revoke:{token_id}",
            )


# ---- MCP client identification -----------------------------------------------------------------
_CLIENT_TEXT = re.compile(r"[^A-Za-z0-9 ._@()/+:-]")


def clean_client_text(value: Any, limit: int) -> str | None:
    """Self-reported client name/version: printable ASCII subset only, bounded, or None."""
    if not isinstance(value, str):
        return None
    cleaned = _CLIENT_TEXT.sub("", value).strip()[:limit]
    return cleaned or None


async def record_mcp_client(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    token_id: UUID,
    client_info: Any,
) -> None:
    """Remember which MCP client connected with a token (shown in Settings > Connections)."""
    info = client_info if isinstance(client_info, dict) else {}
    name = clean_client_text(info.get("name"), 80) or "unknown client"
    version = clean_client_text(info.get("version"), 40)
    try:
        async with tenant_transaction(session, tenant_id, workspace_id):
            await session.execute(
                text(
                    "UPDATE access_tokens SET last_client_name = :name, "
                    "last_client_version = :version, last_client_at = now(), "
                    "last_used_at = now() WHERE tenant_id = :t AND workspace_id = :w AND id = :id"
                ),
                {
                    "name": name,
                    "version": version,
                    "t": tenant_id,
                    "w": workspace_id,
                    "id": token_id,
                },
            )
    except Exception:  # noqa: BLE001 - connection tracking must never fail the MCP handshake
        logger.warning("access_token.client_record_failed", extra={"token_id": str(token_id)})
