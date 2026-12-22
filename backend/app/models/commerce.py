from datetime import datetime
from enum import StrEnum
from uuid import UUID

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    Enum,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    String,
    UniqueConstraint,
    Uuid,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, UUIDPrimaryKeyMixin


class PlanVersionStatus(StrEnum):
    DRAFT = "draft"
    ACTIVE = "active"
    RETIRED = "retired"


class SubscriptionStatus(StrEnum):
    TRIAL = "trial"
    ACTIVE = "active"
    GRACE = "grace"
    SUSPENDED = "suspended"
    CANCELED = "canceled"
    EXPIRED = "expired"


class LimitMode(StrEnum):
    FINITE = "finite"
    UNLIMITED = "unlimited"


class ReservationStatus(StrEnum):
    ACTIVE = "active"
    COMMITTED = "committed"
    RELEASED = "released"
    EXPIRED = "expired"


plan_version_status_enum = Enum(
    PlanVersionStatus,
    name="plan_version_status",
    values_callable=lambda x: [e.value for e in x],
)
subscription_status_enum = Enum(
    SubscriptionStatus,
    name="subscription_status",
    values_callable=lambda x: [e.value for e in x],
)
limit_mode_enum = Enum(LimitMode, name="limit_mode", values_callable=lambda x: [e.value for e in x])
reservation_status_enum = Enum(
    ReservationStatus,
    name="reservation_status",
    values_callable=lambda x: [e.value for e in x],
)


class Plan(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "plans"

    code: Mapped[str] = mapped_column(String(80), nullable=False, unique=True)
    name: Mapped[str] = mapped_column(String(160), nullable=False)


class PlanVersion(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "plan_versions"
    __table_args__ = (UniqueConstraint("plan_id", "version", name="uq_plan_versions_plan_version"),)

    plan_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("plans.id", ondelete="CASCADE"), nullable=False
    )
    version: Mapped[int] = mapped_column(BigInteger, nullable=False)
    status: Mapped[PlanVersionStatus] = mapped_column(
        plan_version_status_enum, nullable=False, default=PlanVersionStatus.DRAFT
    )


class EntitlementDefinition(TimestampMixin, Base):
    __tablename__ = "entitlement_definitions"

    key: Mapped[str] = mapped_column(String(120), primary_key=True)
    unit: Mapped[str] = mapped_column(String(80), nullable=False)
    description: Mapped[str] = mapped_column(String(500), nullable=False)


class PlanEntitlement(TimestampMixin, Base):
    __tablename__ = "plan_entitlements"
    __table_args__ = (
        CheckConstraint(
            "(limit_mode = 'finite' AND limit_value IS NOT NULL AND limit_value >= 0) "
            "OR (limit_mode = 'unlimited' AND limit_value IS NULL)",
            name="valid_limit",
        ),
    )

    plan_version_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("plan_versions.id", ondelete="CASCADE"), primary_key=True
    )
    entitlement_key: Mapped[str] = mapped_column(
        String(120),
        ForeignKey("entitlement_definitions.key", ondelete="RESTRICT"),
        primary_key=True,
    )
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    limit_mode: Mapped[LimitMode] = mapped_column(limit_mode_enum, nullable=False)
    limit_value: Mapped[int | None] = mapped_column(BigInteger)


class Subscription(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "subscriptions"
    __table_args__ = (
        UniqueConstraint("tenant_id", name="uq_subscriptions_tenant_id"),
        CheckConstraint("current_period_end > current_period_start", name="valid_period"),
        Index("ix_subscriptions_tenant_status", "tenant_id", "status"),
    )

    tenant_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False
    )
    plan_version_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("plan_versions.id", ondelete="RESTRICT"), nullable=False
    )
    status: Mapped[SubscriptionStatus] = mapped_column(subscription_status_enum, nullable=False)
    current_period_start: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    current_period_end: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class EntitlementOverride(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "entitlement_overrides"
    __table_args__ = (
        UniqueConstraint(
            "tenant_id", "entitlement_key", name="uq_entitlement_overrides_tenant_key"
        ),
        CheckConstraint(
            "limit_mode IS NULL OR "
            "(limit_mode = 'finite' AND limit_value IS NOT NULL AND limit_value >= 0) OR "
            "(limit_mode = 'unlimited' AND limit_value IS NULL)",
            name="valid_limit",
        ),
    )

    tenant_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False
    )
    entitlement_key: Mapped[str] = mapped_column(
        String(120), ForeignKey("entitlement_definitions.key", ondelete="RESTRICT"), nullable=False
    )
    enabled_override: Mapped[bool | None] = mapped_column(Boolean)
    limit_mode: Mapped[LimitMode | None] = mapped_column(limit_mode_enum)
    limit_value: Mapped[int | None] = mapped_column(BigInteger)


class UsageEvent(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "usage_events"
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_usage_events_tenant_workspace",
            ondelete="CASCADE",
        ),
        UniqueConstraint(
            "tenant_id",
            "entitlement_key",
            "idempotency_key",
            name="uq_usage_events_tenant_entitlement_idempotency",
        ),
        CheckConstraint("quantity > 0", name="positive_quantity"),
        Index("ix_usage_events_tenant_period", "tenant_id", "occurred_at"),
    )

    tenant_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    workspace_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    entitlement_key: Mapped[str] = mapped_column(
        String(120), ForeignKey("entitlement_definitions.key", ondelete="RESTRICT"), nullable=False
    )
    quantity: Mapped[int] = mapped_column(BigInteger, nullable=False)
    idempotency_key: Mapped[str] = mapped_column(String(160), nullable=False)
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class QuotaReservation(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "quota_reservations"
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_quota_reservations_tenant_workspace",
            ondelete="CASCADE",
        ),
        UniqueConstraint(
            "tenant_id",
            "entitlement_key",
            "idempotency_key",
            name="uq_quota_reservations_tenant_entitlement_idempotency",
        ),
        CheckConstraint("quantity > 0", name="positive_quantity"),
        CheckConstraint("period_end > period_start", name="valid_period"),
        Index(
            "ix_quota_reservations_tenant_period_status",
            "tenant_id",
            "period_start",
            "status",
        ),
    )

    tenant_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    workspace_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    entitlement_key: Mapped[str] = mapped_column(
        String(120), ForeignKey("entitlement_definitions.key", ondelete="RESTRICT"), nullable=False
    )
    quantity: Mapped[int] = mapped_column(BigInteger, nullable=False)
    idempotency_key: Mapped[str] = mapped_column(String(160), nullable=False)
    status: Mapped[ReservationStatus] = mapped_column(
        reservation_status_enum, nullable=False, default=ReservationStatus.ACTIVE
    )
    period_start: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    period_end: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
