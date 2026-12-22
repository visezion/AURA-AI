from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import ForeignKeyConstraint, UniqueConstraint

from app.core.tenancy import RUNTIME_DATABASE_ROLE, tenant_transaction
from app.models import Membership, MembershipRole, Organization, PlatformUser, Workspace


def test_tenant_owned_models_have_required_scope() -> None:
    assert Workspace.__table__.c.tenant_id.nullable is False
    assert Membership.__table__.c.tenant_id.nullable is False
    assert Membership.__table__.c.workspace_id.nullable is False
    assert "tenant_id" not in Organization.__table__.c
    assert "tenant_id" not in PlatformUser.__table__.c


def test_workspace_identity_and_membership_foreign_key_include_tenant() -> None:
    workspace_unique_columns = {
        tuple(column.name for column in constraint.columns)
        for constraint in Workspace.__table__.constraints
        if isinstance(constraint, UniqueConstraint)
    }
    membership_foreign_keys = {
        tuple(element.target_fullname for element in constraint.elements)
        for constraint in Membership.__table__.constraints
        if isinstance(constraint, ForeignKeyConstraint)
    }

    assert ("tenant_id", "id") in workspace_unique_columns
    assert ("workspaces.tenant_id", "workspaces.id") in membership_foreign_keys


def test_identity_mapping_and_baseline_role_are_explicit() -> None:
    identity_unique_columns = {
        tuple(column.name for column in constraint.columns)
        for constraint in PlatformUser.__table__.constraints
        if isinstance(constraint, UniqueConstraint)
    }

    assert ("identity_issuer", "identity_subject") in identity_unique_columns
    assert Membership.__table__.c.role.nullable is False
    assert set(MembershipRole) == {"owner", "admin", "operator", "viewer"}


def test_identity_migration_uses_a_narrow_security_definer_function() -> None:
    migration = (
        Path(__file__).parents[1]
        / "alembic"
        / "versions"
        / "20261222_0003_identity_membership_rbac.py"
    ).read_text(encoding="utf-8")

    assert "SECURITY DEFINER" in migration
    assert "SET search_path = public, pg_temp" in migration
    assert "REVOKE ALL ON FUNCTION resolve_platform_user" in migration
    assert "GRANT EXECUTE ON FUNCTION resolve_platform_user" in migration


def test_initial_migration_contains_fail_closed_rls_and_restricted_role() -> None:
    migration = (
        Path(__file__).parents[1] / "alembic" / "versions" / "20261222_0001_tenant_foundation.py"
    ).read_text(encoding="utf-8")

    assert "NOBYPASSRLS" in migration
    assert "NOSUPERUSER" in migration
    assert "FORCE ROW LEVEL SECURITY" in migration
    assert "current_setting('aura.tenant_id', true)::uuid" in migration
    assert "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES" not in migration
    for table in ("organizations", "workspaces", "memberships"):
        assert f'_enable_tenant_rls("{table}"' in migration


def test_runtime_role_provisioning_uses_separate_unprivileged_login() -> None:
    repository_root = Path(__file__).parents[2]
    provisioning = (
        repository_root / "infrastructure" / "postgres" / "init-runtime-role.sh"
    ).read_text(encoding="utf-8")
    compose = (repository_root / "docker-compose.yml").read_text(encoding="utf-8")

    assert "NOBYPASSRLS" in provisioning
    assert "NOSUPERUSER" in provisioning
    assert "GRANT aura_runtime" in provisioning
    assert "AURA_DATABASE_URL" in compose
    assert "POSTGRES_APP_PASSWORD" in compose
    assert "AURA_MIGRATION_DATABASE_URL" in compose
    assert "service_completed_successfully" in compose


class _Transaction:
    async def __aenter__(self) -> None:
        return None

    async def __aexit__(self, *_: object) -> None:
        return None


class _Session:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, str] | None]] = []

    def begin(self) -> _Transaction:
        return _Transaction()

    async def execute(self, statement: object, parameters: dict[str, str] | None = None) -> None:
        self.calls.append((str(statement), parameters))


@pytest.mark.asyncio
async def test_tenant_transaction_sets_role_and_local_context() -> None:
    tenant_id = uuid4()
    workspace_id = uuid4()
    session = _Session()

    async with tenant_transaction(session, tenant_id, workspace_id):  # type: ignore[arg-type]
        pass

    assert session.calls[0] == (f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}", None)
    assert session.calls[1][1] == {"setting": "aura.tenant_id", "value": str(tenant_id)}
    assert session.calls[2][1] == {
        "setting": "aura.workspace_id",
        "value": str(workspace_id),
    }
