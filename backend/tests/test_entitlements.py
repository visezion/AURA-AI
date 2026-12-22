from pathlib import Path
from uuid import uuid4

from sqlalchemy import CheckConstraint, UniqueConstraint

from app.core.entitlements import _decision
from app.models import PlanEntitlement, QuotaReservation, UsageEvent


def test_entitlement_schema_has_limit_and_idempotency_constraints() -> None:
    plan_checks = {
        constraint.name
        for constraint in PlanEntitlement.__table__.constraints
        if isinstance(constraint, CheckConstraint)
    }
    reservation_uniques = {
        tuple(column.name for column in constraint.columns)
        for constraint in QuotaReservation.__table__.constraints
        if isinstance(constraint, UniqueConstraint)
    }
    usage_uniques = {
        tuple(column.name for column in constraint.columns)
        for constraint in UsageEvent.__table__.constraints
        if isinstance(constraint, UniqueConstraint)
    }

    assert "ck_plan_entitlements_valid_limit" in plan_checks
    expected = ("tenant_id", "entitlement_key", "idempotency_key")
    assert expected in reservation_uniques
    assert expected in usage_uniques


def test_entitlement_migration_forces_rls_on_every_tenant_table() -> None:
    migration = (
        Path(__file__).parents[1] / "alembic" / "versions" / "20261222_0004_entitlement_kernel.py"
    ).read_text(encoding="utf-8")

    assert "FORCE ROW LEVEL SECURITY" in migration
    for table in (
        "subscriptions",
        "entitlement_overrides",
        "usage_events",
        "quota_reservations",
    ):
        assert table in migration


def test_quota_decision_reports_finite_and_unlimited_remaining_capacity() -> None:
    finite = _decision(
        reservation_id=uuid4(),
        entitlement_key="ai.requests",
        quantity=2,
        limit=10,
        consumed=3,
        reserved=2,
    )
    unlimited = _decision(
        reservation_id=uuid4(),
        entitlement_key="storage.bytes",
        quantity=2,
        limit=None,
        consumed=3,
        reserved=2,
    )

    assert finite.remaining == 5
    assert unlimited.remaining is None
