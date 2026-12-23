"""Platform runtime tables: durable jobs, emergency stops, stored objects, feature flags."""

from datetime import datetime
from enum import StrEnum
from typing import Any
from uuid import UUID

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    String,
    UniqueConstraint,
    Uuid,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, UUIDPrimaryKeyMixin

ZERO_UUID = "00000000-0000-0000-0000-000000000000"


class JobStatus(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    DEAD_LETTERED = "dead_lettered"
    CANCELLED = "cancelled"


class StopCapability(StrEnum):
    ALL = "all"
    PUBLISHING = "publishing"
    AI = "ai"
    JOBS = "jobs"


class ScanStatus(StrEnum):
    PENDING = "pending"
    CLEAN = "clean"
    INFECTED = "infected"
    ERROR = "error"


def _in(column: str, enum: type[StrEnum]) -> str:
    return f"{column} IN ({', '.join(repr(member.value) for member in enum)})"


class Job(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "jobs"
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_jobs_tenant_workspace",
            ondelete="CASCADE",
        ),
        UniqueConstraint("tenant_id", "idempotency_key", name="uq_jobs_tenant_idempotency"),
        CheckConstraint(_in("status", JobStatus), name="status_valid"),
        CheckConstraint("attempts >= 0 AND max_attempts > 0", name="attempts_valid"),
        Index("ix_jobs_status_next_run", "status", "next_run_at"),
        Index("ix_jobs_tenant_workspace_status", "tenant_id", "workspace_id", "status"),
    )

    tenant_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    workspace_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    type: Mapped[str] = mapped_column(String(120), nullable=False)
    payload_version: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    payload: Mapped[dict[str, Any]] = mapped_column(
        JSON().with_variant(JSONB, "postgresql"), nullable=False
    )
    idempotency_key: Mapped[str] = mapped_column(String(160), nullable=False)
    status: Mapped[str] = mapped_column(String(20), nullable=False, server_default="queued")
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    max_attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default="5")
    next_run_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    cancel_requested: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    last_error_code: Mapped[str | None] = mapped_column(String(80))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class EmergencyStop(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    """A null tenant_id is a platform-wide stop, writable only by the migration/owner role."""

    __tablename__ = "emergency_stops"
    __table_args__ = (
        CheckConstraint(_in("capability", StopCapability), name="capability_valid"),
        Index(
            "uq_emergency_stops_active_scope",
            text(f"coalesce(tenant_id, '{ZERO_UUID}'::uuid)"),
            "capability",
            unique=True,
            postgresql_where=text("active"),
        ),
    )

    tenant_id: Mapped[UUID | None] = mapped_column(
        Uuid, ForeignKey("organizations.id", ondelete="CASCADE")
    )
    capability: Mapped[str] = mapped_column(String(20), nullable=False)
    reason: Mapped[str] = mapped_column(String(500), nullable=False)
    active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("true"))
    engaged_by: Mapped[UUID | None] = mapped_column(
        Uuid, ForeignKey("platform_users.id", ondelete="SET NULL")
    )
    released_by: Mapped[UUID | None] = mapped_column(
        Uuid, ForeignKey("platform_users.id", ondelete="SET NULL")
    )
    released_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class FeatureFlag(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    """Null tenant_id is the platform default; a tenant row overrides it (ADR-025)."""

    __tablename__ = "feature_flags"
    __table_args__ = (
        Index(
            "uq_feature_flags_scope_key",
            text(f"coalesce(tenant_id, '{ZERO_UUID}'::uuid)"),
            "key",
            unique=True,
        ),
    )

    tenant_id: Mapped[UUID | None] = mapped_column(
        Uuid, ForeignKey("organizations.id", ondelete="CASCADE")
    )
    key: Mapped[str] = mapped_column(String(80), nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False)
    updated_by: Mapped[UUID | None] = mapped_column(
        Uuid, ForeignKey("platform_users.id", ondelete="SET NULL")
    )


class StoredObject(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "stored_objects"
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_stored_objects_tenant_workspace",
            ondelete="CASCADE",
        ),
        UniqueConstraint("tenant_id", "object_key", name="uq_stored_objects_tenant_key"),
        UniqueConstraint("tenant_id", "idempotency_key", name="uq_stored_objects_tenant_idem"),
        CheckConstraint(_in("scan_status", ScanStatus), name="scan_status_valid"),
        CheckConstraint("size_bytes > 0", name="positive_size"),
        Index("ix_stored_objects_tenant_workspace", "tenant_id", "workspace_id", "scan_status"),
    )

    tenant_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    workspace_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    object_key: Mapped[str] = mapped_column(String(300), nullable=False)
    display_name: Mapped[str | None] = mapped_column(String(200))
    content_type: Mapped[str] = mapped_column(String(120), nullable=False)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    sha256: Mapped[str | None] = mapped_column(String(64))
    expected_sha256: Mapped[str | None] = mapped_column(String(64))
    scan_status: Mapped[str] = mapped_column(String(10), nullable=False, server_default="pending")
    scan_signature: Mapped[str | None] = mapped_column(String(120))
    uploaded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    scanned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    idempotency_key: Mapped[str] = mapped_column(String(160), nullable=False)
    created_by: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("platform_users.id", ondelete="RESTRICT"), nullable=False
    )
