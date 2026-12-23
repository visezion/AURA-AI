# ruff: noqa: S105, S106 - fixed fake token fields in unit tests.
"""Unit tests for the oversight routes: authentication, role denial and validation.

No database is used: the identity, session and authorization are replaced, so these tests prove
the HTTP contract (401/403/422) and the permission model. Live behaviour is covered by
tests/integration/test_postgres_oversight.py.
"""

from collections.abc import Iterator
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.api.deps import request_identity
from app.core import access_tokens as at
from app.core.authentication import IdentityPrincipal
from app.core.authorization import (
    ROLE_PERMISSIONS,
    AuthorizationDeniedError,
    Permission,
    restrict_for_token,
)
from app.core.database import get_database_session
from app.main import app
from app.models import MembershipRole
from app.ops import audit, health, runs

T, W = uuid4(), uuid4()
BASE = f"/api/v1/tenants/{T}/workspaces/{W}"
IDENTITY = IdentityPrincipal(subject="s", issuer="i", audience="a")


@pytest.fixture
def client() -> Iterator[TestClient]:
    async def no_session():
        yield None

    app.dependency_overrides[request_identity] = lambda: IDENTITY
    app.dependency_overrides[get_database_session] = no_session
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.pop(request_identity, None)
    app.dependency_overrides.pop(get_database_session, None)


@pytest.fixture
def deny(monkeypatch: pytest.MonkeyPatch):
    async def denied(*args, **kwargs):
        raise AuthorizationDeniedError

    for module in (runs, audit, health):
        monkeypatch.setattr(module, "authorize_membership", denied)


def test_all_oversight_routes_require_authentication() -> None:
    with TestClient(app) as anonymous:
        for path in (
            "/agent-runs", "/agent-run-stats", "/audit-events", "/audit-events/export",
            "/audit-retention", "/health",
        ):  # fmt: skip
            response = anonymous.get(BASE + path)
            assert response.status_code == 401, path
        put = anonymous.put(
            BASE + "/audit-retention", json={"retention_days": 90, "expected_version": 0}
        )
        assert put.status_code == 401


@pytest.mark.usefixtures("deny")
def test_role_denial_is_403_everywhere(client: TestClient) -> None:
    for path in (
        "/agent-runs", "/agent-run-stats", "/audit-events", "/audit-events/export",
        "/audit-retention", "/health",
    ):  # fmt: skip
        response = client.get(BASE + path)
        assert response.status_code == 403, path
        assert response.json()["detail"]["code"] == "access_denied"
    put = client.put(
        BASE + "/audit-retention",
        json={"retention_days": 90, "expected_version": 0},
        headers={"Idempotency-Key": "k"},
    )
    assert put.status_code == 403


@pytest.mark.usefixtures("deny")
@pytest.mark.parametrize(
    "path",
    [
        "/agent-runs?limit=0", "/agent-runs?limit=101", "/agent-runs?status=nope",
        "/agent-runs?agent_key=Bad Key", "/agent-runs?product_id=x", "/agent-runs?since=yesterday",
        "/agent-runs?cursor=" + "x" * 301, "/agent-run-stats?days=0", "/agent-run-stats?days=91",
        "/audit-events?limit=201", "/audit-events?scope=global", "/audit-events?action=A B",
        "/audit-events?actor_user_id=1", "/audit-events?resource_id=1", "/audit-events?from=x",
        "/audit-events/export?scope=other",
    ],
)  # fmt: skip
def test_query_validation_runs_before_authorization(client: TestClient, path: str) -> None:
    assert client.get(BASE + path).status_code == 422


def test_retention_write_validation(client: TestClient) -> None:
    headers = {"Idempotency-Key": "k"}
    url = BASE + "/audit-retention"
    assert client.put(url, json={"retention_days": 90}, headers=headers).status_code == 422
    assert (
        client.put(
            url, json={"retention_days": 90, "expected_version": -1}, headers=headers
        ).status_code
        == 422
    )
    assert (
        client.put(
            url, json={"retention_days": 90, "expected_version": 0, "x": 1}, headers=headers
        ).status_code
        == 422
    )
    assert client.put(url, json={"retention_days": 90, "expected_version": 0}).status_code == 422


def test_invalid_cursor_maps_to_422(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    async def allowed(*args, **kwargs):
        return None

    monkeypatch.setattr(runs, "authorize_membership", allowed)
    response = client.get(BASE + "/agent-runs?cursor=!!!")
    assert response.status_code == 422 and response.json()["detail"]["code"] == "invalid_cursor"


# ---- permission model ------------------------------------------------------------------------
def test_audit_permissions_are_admin_and_owner_only() -> None:
    assert Permission.AUDIT_READ in ROLE_PERMISSIONS[MembershipRole.ADMIN]
    assert Permission.AUDIT_READ in ROLE_PERMISSIONS[MembershipRole.OWNER]
    for role in (MembershipRole.OPERATOR, MembershipRole.VIEWER):
        assert Permission.AUDIT_READ not in ROLE_PERMISSIONS[role]
    # Only owners change retention.
    assert Permission.AUDIT_RETENTION_MANAGE in ROLE_PERMISSIONS[MembershipRole.OWNER]
    assert Permission.AUDIT_RETENTION_MANAGE not in ROLE_PERMISSIONS[MembershipRole.ADMIN]


def test_health_needs_operator_and_tokens_never_read_audit() -> None:
    assert Permission.WORKSPACE_WRITE not in ROLE_PERMISSIONS[MembershipRole.VIEWER]
    assert Permission.WORKSPACE_WRITE in ROLE_PERMISSIONS[MembershipRole.OPERATOR]
    principal = IdentityPrincipal(
        subject="s", issuer="i", audience="a", token_id=uuid4(), token_name="n",
        token_role="admin", token_scopes=("workspace:read",), token_tenant_id=T,
        token_workspace_id=W,
    )  # fmt: skip
    _, permissions = restrict_for_token(principal, T, W, MembershipRole.ADMIN)
    assert Permission.AUDIT_READ not in permissions
    assert Permission.AUDIT_RETENTION_MANAGE not in permissions


def test_token_policy_allows_run_list_only_for_get() -> None:
    assert at.route_policy("GET", f"/api/v1/tenants/{T}/workspaces/{W}/agent-runs") is not None
    assert at.route_policy("POST", f"/api/v1/tenants/{T}/workspaces/{W}/agent-runs") is None
    assert at.route_policy("GET", f"/api/v1/tenants/{T}/workspaces/{W}/audit-events") is None
    assert at.route_policy("GET", f"/api/v1/tenants/{T}/workspaces/{W}/health") is None


# ---- CSV safety --------------------------------------------------------------------------------
def test_csv_safe_prefixes_formula_cells() -> None:
    for cell in ("=1+1", "+1", "-1", "@a", "\tx", "\rx"):
        assert audit.csv_safe(cell) == "'" + cell
    assert audit.csv_safe("safe") == "safe" and audit.csv_safe(None) == ""
