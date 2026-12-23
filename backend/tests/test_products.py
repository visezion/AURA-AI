from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient
from sqlalchemy import CheckConstraint, UniqueConstraint

from app.main import app
from app.models import Product


def test_product_schema_has_scope_idempotency_and_version_constraints() -> None:
    uniques = {
        tuple(column.name for column in constraint.columns)
        for constraint in Product.__table__.constraints
        if isinstance(constraint, UniqueConstraint)
    }
    checks = {
        constraint.name
        for constraint in Product.__table__.constraints
        if isinstance(constraint, CheckConstraint)
    }

    assert ("tenant_id", "workspace_id", "slug") in uniques
    assert ("tenant_id", "idempotency_key") in uniques
    assert "ck_products_positive_version" in checks


def test_product_migration_forces_rls_and_keeps_audit_append_only() -> None:
    migration = (
        Path(__file__).parents[1] / "alembic" / "versions" / "20261223_0005_products.py"
    ).read_text(encoding="utf-8")

    assert migration.count("FORCE ROW LEVEL SECURITY") == 1
    assert '_enable_rls("products")' in migration
    assert '_enable_rls("audit_events")' in migration
    assert "GRANT SELECT, INSERT ON audit_events TO aura_runtime" in migration


def test_product_registration_requires_authentication() -> None:
    tenant_id, workspace_id = uuid4(), uuid4()
    with TestClient(app) as client:
        response = client.post(
            f"/api/v1/tenants/{tenant_id}/workspaces/{workspace_id}/products",
            headers={"Idempotency-Key": "request-1"},
            json={"slug": "launch", "name": "Launch"},
        )

    assert response.status_code == 401
