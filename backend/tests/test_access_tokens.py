# ruff: noqa: S105, S106 - fixed fake token fields in unit tests.
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi import HTTPException, Request

from app.core import access_tokens as at
from app.core.authentication import IdentityPrincipal
from app.core.authorization import (
    AuthorizationDeniedError,
    Permission,
    authorize_tenant,
    restrict_for_token,
)
from app.core.config import Settings
from app.models import MembershipRole

T, W = uuid4(), uuid4()


def _principal(role="operator", scopes=("workspace:read",), tenant=T, workspace=W):
    return IdentityPrincipal(
        subject="s", issuer="i", audience="a", token_id=uuid4(), token_name="n",
        token_role=role, token_scopes=tuple(scopes), token_tenant_id=tenant,
        token_workspace_id=workspace,
    )  # fmt: skip


# ---- token format, hashing -------------------------------------------------------------------
def test_token_format_is_scanner_friendly_and_parses() -> None:
    token_id, secret, raw = at.new_token()
    assert raw.startswith("aura_pat_") and len(secret) == 43
    assert at.parse_token(raw) == (token_id, secret)
    assert at.parse_token(raw + "x") is None
    assert at.parse_token(raw.replace("aura_pat_", "aura_xxx_")) is None
    assert at.parse_token("aura_pat_" + "z" * 32 + "_" + secret) is None


def test_hash_verify_is_constant_time_and_bound_to_id() -> None:
    from app.core.secrets import wrapper_from_settings

    key_id = wrapper_from_settings().active_key_id
    token_id, secret, _ = at.new_token()
    digest = at.hash_secret(key_id, token_id, secret)
    assert len(digest) == 32 and secret.encode() not in digest
    assert at.verify_secret(key_id, token_id, secret, digest)
    tampered = secret[:-1] + ("B" if secret.endswith("A") else "A")
    assert not at.verify_secret(key_id, token_id, tampered, digest)
    assert not at.verify_secret(key_id, uuid4(), secret, digest)  # digest is bound to the id
    assert not at.verify_secret("retired-key", token_id, secret, digest)  # unknown key fails closed


def test_two_tokens_never_share_a_secret() -> None:
    assert len({at.new_token()[1] for _ in range(50)}) == 50


# ---- scopes and roles ------------------------------------------------------------------------
def test_scope_validation() -> None:
    assert at.validate_scopes("operator", ["workspace:read", "content:write", "content:write"]) == (
        "workspace:read", "content:write",
    )  # fmt: skip
    with pytest.raises(at.AccessTokenError) as unknown:
        at.validate_scopes("operator", ["workspace:read", "root"])
    assert unknown.value.code == "invalid_scope"
    with pytest.raises(at.AccessTokenError) as empty:
        at.validate_scopes("operator", [])
    assert empty.value.code == "invalid_scope"
    with pytest.raises(at.AccessTokenError) as viewer:
        at.validate_scopes("viewer", ["workspace:read", "content:approve"])
    assert viewer.value.code == "scope_exceeds_role"
    assert at.validate_scopes("viewer", ["workspace:read", "knowledge:read"])


def test_default_scopes_do_not_include_approve_or_publish() -> None:
    assert "content:approve" not in at.DEFAULT_SCOPES
    assert "publish:schedule" not in at.DEFAULT_SCOPES
    assert set(at.DEFAULT_SCOPES) <= at.ALL_SCOPES
    assert "owner" not in at.TOKEN_ROLES


def test_effective_role_is_the_lower_of_user_and_token() -> None:
    assert at.intersect_role(MembershipRole.OWNER, "operator") is MembershipRole.OPERATOR
    assert at.intersect_role(MembershipRole.VIEWER, "admin") is MembershipRole.VIEWER
    assert at.intersect_role(MembershipRole.ADMIN, "admin") is MembershipRole.ADMIN


def test_restrict_for_token_caps_role_scopes_and_workspace() -> None:
    role, perms = restrict_for_token(_principal("operator"), T, W, MembershipRole.OWNER)
    assert role is MembershipRole.OPERATOR
    assert Permission.WORKSPACE_WRITE in perms and Permission.CONTENT_APPROVE not in perms
    assert Permission.MEMBERSHIP_MANAGE not in perms and Permission.BILLING_MANAGE not in perms
    approving = _principal("operator", ("workspace:read", "content:approve"))
    assert (
        Permission.CONTENT_APPROVE in restrict_for_token(approving, T, W, MembershipRole.ADMIN)[1]
    )
    # a demoted user is capped to their CURRENT role even if the token says admin
    role, perms = restrict_for_token(_principal("admin"), T, W, MembershipRole.VIEWER)
    assert role is MembershipRole.VIEWER and Permission.WORKSPACE_WRITE not in perms
    # admin tokens still never hold tenant/admin-only permissions
    _, admin_perms = restrict_for_token(_principal("admin"), T, W, MembershipRole.OWNER)
    assert admin_perms <= {
        Permission.WORKSPACE_READ, Permission.WORKSPACE_WRITE, Permission.CONTENT_APPROVE,
    }  # fmt: skip
    with pytest.raises(AuthorizationDeniedError):
        restrict_for_token(_principal(), uuid4(), W, MembershipRole.OWNER)  # other tenant
    with pytest.raises(AuthorizationDeniedError):
        restrict_for_token(_principal(), T, uuid4(), MembershipRole.OWNER)  # other workspace
    with pytest.raises(AuthorizationDeniedError):
        restrict_for_token(_principal("owner"), T, W, MembershipRole.OWNER)


@pytest.mark.asyncio
async def test_tenant_level_authorization_is_refused_for_tokens() -> None:
    with pytest.raises(AuthorizationDeniedError):
        await authorize_tenant(None, _principal(), T, Permission.WORKSPACE_READ)  # type: ignore[arg-type]


# ---- route policy ----------------------------------------------------------------------------
def _path(rest: str, t=T, w=W) -> str:
    return f"/api/v1/tenants/{t}/workspaces/{w}/{rest}"


@pytest.mark.parametrize(
    ("method", "rest", "scope"),
    [
        ("GET", "products", "workspace:read"),
        ("POST", f"products/{uuid4()}/knowledge/search", "knowledge:read"),
        ("POST", f"products/{uuid4()}/knowledge/sources", "knowledge:write"),
        ("POST", f"products/{uuid4()}/research/runs", "research:run"),
        ("POST", f"products/{uuid4()}/content/generate", "content:write"),
        ("POST", f"products/{uuid4()}/content/external-draft", "content:write"),
        ("PATCH", f"content/{uuid4()}", "content:write"),
        ("POST", f"content/{uuid4()}/approve", "content:approve"),
        ("POST", "campaigns", "campaigns:write"),
        ("POST", f"campaigns/{uuid4()}/strategy", "campaigns:write"),
        ("POST", "publications", "publish:schedule"),
        ("GET", "analytics/insights", "workspace:read"),
    ],
)
def test_allow_listed_routes_require_their_scope(method: str, rest: str, scope: str) -> None:
    policy = at.route_policy(method, _path(rest))
    assert policy is not None and (policy[0], policy[1]) == (T, W)
    assert scope in policy[2]


@pytest.mark.parametrize(
    ("method", "rest"),
    [
        ("GET", "access-tokens"),  # tokens cannot manage tokens
        ("POST", "access-tokens"),
        ("DELETE", f"access-tokens/{uuid4()}"),
        ("POST", f"content/{uuid4()}/reject"),
        ("DELETE", f"products/{uuid4()}/knowledge/sources/{uuid4()}"),
        ("POST", "products"),
        ("POST", "channels/mastodon/connect"),
        ("PUT", f"campaigns/{uuid4()}/automation"),
        ("GET", "ai/providers"),
        ("GET", "emergency-stop"),
        ("GET", "../members"),
    ],
)
def test_everything_else_is_default_deny(method: str, rest: str) -> None:
    assert at.route_policy(method, _path(rest)) is None


@pytest.mark.parametrize(
    "path",
    [
        f"/api/v1/tenants/{T}/members",
        f"/api/v1/tenants/{T}/ai/providers",
        "/api/v1/admin/tenants",
        "/api/v1/billing/webhooks",
        "/api/v1/catalog/workspaces",
        "/api/v1/browser-session",
    ],
)
def test_platform_admin_tenant_and_account_routes_are_never_reachable(path: str) -> None:
    for method in ("GET", "POST", "PUT", "PATCH", "DELETE"):
        assert at.route_policy(method, path) is None


# ---- authentication ------------------------------------------------------------------------
def _resolved(**overrides) -> at._Resolved:
    token_id, secret, raw = at.new_token()
    from app.core.secrets import wrapper_from_settings

    key_id = wrapper_from_settings().active_key_id
    base = dict(
        id=token_id, tenant_id=T, workspace_id=W, user_id=uuid4(), issuer="iss", subject="sub",
        user_active=True, name="Claude Code", role="operator",
        scopes=("workspace:read", "content:write"), key_id=key_id,
        token_hash=at.hash_secret(key_id, token_id, secret),
        expires_at=datetime.now(UTC) + timedelta(days=1), revoked_at=None,
    )  # fmt: skip
    base.update(overrides)
    resolved = at._Resolved(**base)
    resolved_raw = raw
    return resolved, resolved_raw  # type: ignore[return-value]


def _request(method: str, path: str) -> Request:
    return Request(
        {"type": "http", "method": method, "path": path, "headers": [], "client": ("1.2.3.4", 1)}
    )


@pytest.fixture
def patched(monkeypatch):
    events: list[str] = []

    async def denied(session, token, reason):
        events.append(reason)

    async def touch(session, token_id, ip):
        events.append("touch")

    monkeypatch.setattr(at, "_audit_denied", denied)
    monkeypatch.setattr(at, "_touch", touch)

    def install(resolved):
        async def resolve(session, token_id):
            return resolved if resolved and resolved.id == token_id else None

        monkeypatch.setattr(at, "_resolve", resolve)

    return events, install


async def _auth(raw: str, method: str, path: str, **kwargs):
    settings = Settings(_env_file=None, rate_limit_enabled=False)
    return await at.authenticate_access_token(
        raw,
        _request(method, path),
        None,
        settings,
        **kwargs,  # type: ignore[arg-type]
    )


@pytest.mark.asyncio
async def test_valid_token_yields_a_capped_principal(patched) -> None:
    events, install = patched
    resolved, raw = _resolved()
    install(resolved)
    principal = await _auth(raw, "GET", _path("products"))
    assert (principal.token_id, principal.token_name) == (resolved.id, "Claude Code")
    assert principal.token_role == "operator" and principal.token_scopes == resolved.scopes
    assert (principal.subject, principal.issuer) == ("sub", "iss")
    assert events == ["touch"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("override", "code", "audited"),
    [
        (
            {"expires_at": datetime.now(UTC) - timedelta(seconds=1)},
            "access_token_expired",
            "expired",
        ),
        ({"revoked_at": datetime.now(UTC)}, "access_token_revoked", "revoked"),
        ({"user_active": False}, "invalid_access_token", "user_inactive"),
    ],
)
async def test_expired_revoked_and_suspended_user_tokens_fail(
    patched, override, code, audited
) -> None:
    events, install = patched
    resolved, raw = _resolved(**override)
    install(resolved)
    with pytest.raises(HTTPException) as exc:
        await _auth(raw, "GET", _path("products"))
    assert exc.value.status_code == 401 and exc.value.detail["code"] == code
    assert exc.value.headers["WWW-Authenticate"] == "Bearer"
    assert events == [audited]


@pytest.mark.asyncio
async def test_unknown_malformed_or_wrong_secret_is_a_uniform_401(patched) -> None:
    _, install = patched
    resolved, raw = _resolved()
    install(resolved)
    for bad in (
        "aura_pat_nope",
        raw[:-1] + ("A" if raw[-1] != "A" else "B"),
        f"aura_pat_{uuid4().hex}_{'A' * 43}",
    ):
        with pytest.raises(HTTPException) as exc:
            await _auth(bad, "GET", _path("products"))
        assert exc.value.status_code == 401 and exc.value.detail == {"code": "invalid_access_token"}


@pytest.mark.asyncio
async def test_route_scope_and_workspace_policy_is_enforced(patched) -> None:
    events, install = patched
    resolved, raw = _resolved()
    install(resolved)
    with pytest.raises(HTTPException) as scope:
        await _auth(raw, "POST", _path(f"content/{uuid4()}/approve"))
    assert scope.value.status_code == 403 and scope.value.detail["code"] == "token_scope_denied"
    with pytest.raises(HTTPException) as route:
        await _auth(raw, "GET", f"/api/v1/tenants/{T}/members")
    assert route.value.detail["code"] == "token_route_denied"
    with pytest.raises(HTTPException) as other:
        await _auth(raw, "GET", _path("products", t=uuid4()))  # another tenant
    assert other.value.detail["code"] == "token_route_denied"
    with pytest.raises(HTTPException) as other_ws:
        await _auth(raw, "GET", _path("products", w=uuid4()))
    assert other_ws.value.detail["code"] == "token_route_denied"
    assert events == ["scope", "route", "route", "route"]
    # the MCP endpoint authenticates without the per-route policy
    assert await _auth(raw, "POST", "/mcp", enforce_route=False, rate_limit=False)


def test_migration_is_chained_and_rls_forced() -> None:
    source = (
        Path(__file__).parents[1] / "alembic" / "versions" / "20261229_0021_access_tokens.py"
    ).read_text(encoding="utf-8")
    assert 'down_revision: str | None = "20261228_0020"' in source
    assert "FORCE ROW LEVEL SECURITY" in source and "access_tokens_tenant_isolation" in source
    assert "token_hash" in source
