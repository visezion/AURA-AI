from enum import StrEnum
from uuid import UUID

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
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


class ProductStatus(StrEnum):
    ACTIVE = "active"
    ARCHIVED = "archived"


product_status_enum = Enum(
    ProductStatus,
    name="product_status",
    values_callable=lambda values: [value.value for value in values],
)


class Product(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "products"
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_products_tenant_workspace",
            ondelete="CASCADE",
        ),
        UniqueConstraint("tenant_id", "workspace_id", "slug", name="uq_products_scope_slug"),
        UniqueConstraint(
            "tenant_id",
            "idempotency_key",
            name="uq_products_tenant_idempotency",
        ),
        CheckConstraint("slug = lower(slug)", name="slug_lowercase"),
        CheckConstraint("char_length(slug) >= 2", name="slug_min_length"),
        CheckConstraint("version > 0", name="positive_version"),
        Index("ix_products_tenant_workspace_status", "tenant_id", "workspace_id", "status"),
    )

    tenant_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    workspace_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    slug: Mapped[str] = mapped_column(String(80), nullable=False)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    description: Mapped[str | None] = mapped_column(String(1000))
    status: Mapped[ProductStatus] = mapped_column(
        product_status_enum, nullable=False, default=ProductStatus.ACTIVE
    )
    version: Mapped[int] = mapped_column(BigInteger, nullable=False, default=1, server_default="1")
    idempotency_key: Mapped[str] = mapped_column(String(160), nullable=False)


class AuditEvent(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "audit_events"
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_audit_events_tenant_workspace",
            ondelete="CASCADE",
        ),
        UniqueConstraint(
            "tenant_id", "action", "idempotency_key", name="uq_audit_events_action_idempotency"
        ),
        Index("ix_audit_events_tenant_created", "tenant_id", "created_at"),
    )

    tenant_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    workspace_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    actor_user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("platform_users.id", ondelete="RESTRICT"), nullable=False
    )
    action: Mapped[str] = mapped_column(String(120), nullable=False)
    resource_type: Mapped[str] = mapped_column(String(80), nullable=False)
    resource_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    idempotency_key: Mapped[str] = mapped_column(String(160), nullable=False)

    __mapper_args__ = {"confirm_deleted_rows": False}
