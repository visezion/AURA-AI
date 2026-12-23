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


class RecordStatus(StrEnum):
    ACTIVE = "active"
    SUSPENDED = "suspended"
    ARCHIVED = "archived"


class MembershipStatus(StrEnum):
    INVITED = "invited"
    ACTIVE = "active"
    SUSPENDED = "suspended"


class MembershipRole(StrEnum):
    OWNER = "owner"
    ADMIN = "admin"
    OPERATOR = "operator"
    VIEWER = "viewer"


record_status_enum = Enum(
    RecordStatus, name="record_status", values_callable=lambda x: [e.value for e in x]
)
membership_status_enum = Enum(
    MembershipStatus,
    name="membership_status",
    values_callable=lambda x: [e.value for e in x],
)
membership_role_enum = Enum(
    MembershipRole,
    name="membership_role",
    values_callable=lambda x: [e.value for e in x],
)


class PlatformUser(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "platform_users"
    __table_args__ = (
        UniqueConstraint("identity_issuer", "identity_subject", name="uq_platform_users_identity"),
    )

    identity_issuer: Mapped[str] = mapped_column(String(500), nullable=False)
    identity_subject: Mapped[str] = mapped_column(String(255), nullable=False)
    email_normalized: Mapped[str] = mapped_column(String(320), nullable=False, unique=True)
    display_name: Mapped[str] = mapped_column(String(160), nullable=False)
    status: Mapped[RecordStatus] = mapped_column(
        record_status_enum, nullable=False, default=RecordStatus.ACTIVE
    )


class Organization(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "organizations"
    __table_args__ = (
        CheckConstraint("slug = lower(slug)", name="slug_lowercase"),
        CheckConstraint("char_length(slug) >= 3", name="slug_min_length"),
    )

    slug: Mapped[str] = mapped_column(String(80), nullable=False, unique=True)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    status: Mapped[RecordStatus] = mapped_column(
        record_status_enum, nullable=False, default=RecordStatus.ACTIVE
    )
    creation_user_id: Mapped[UUID | None] = mapped_column(Uuid)
    creation_idempotency_key: Mapped[str | None] = mapped_column(String(160))


class Workspace(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "workspaces"
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_workspaces_tenant_id_id"),
        UniqueConstraint("tenant_id", "slug", name="uq_workspaces_tenant_id_slug"),
        CheckConstraint("slug = lower(slug)", name="slug_lowercase"),
        CheckConstraint("char_length(slug) >= 2", name="slug_min_length"),
        UniqueConstraint("tenant_id", "idempotency_key", name="uq_workspaces_tenant_idempotency"),
        Index("ix_workspaces_tenant_status", "tenant_id", "status"),
    )

    tenant_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False
    )
    slug: Mapped[str] = mapped_column(String(80), nullable=False)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    status: Mapped[RecordStatus] = mapped_column(
        record_status_enum, nullable=False, default=RecordStatus.ACTIVE
    )
    version: Mapped[int] = mapped_column(BigInteger, nullable=False, default=1, server_default="1")
    idempotency_key: Mapped[str | None] = mapped_column(String(160))
    # Who suspended the workspace ("platform" = platform operator tenant suspension). Tenant
    # reactivation only restores workspaces the platform suspended.
    suspended_by: Mapped[str | None] = mapped_column(String(20))


class Membership(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "memberships"
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_memberships_tenant_workspace",
            ondelete="CASCADE",
        ),
        UniqueConstraint("tenant_id", "workspace_id", "user_id", name="uq_memberships_scope_user"),
        Index("ix_memberships_tenant_user", "tenant_id", "user_id"),
        Index("ix_memberships_tenant_status", "tenant_id", "status"),
    )

    tenant_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    workspace_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("platform_users.id", ondelete="CASCADE"), nullable=False
    )
    status: Mapped[MembershipStatus] = mapped_column(
        membership_status_enum, nullable=False, default=MembershipStatus.INVITED
    )
    role: Mapped[MembershipRole] = mapped_column(
        membership_role_enum, nullable=False, default=MembershipRole.VIEWER
    )
    version: Mapped[int] = mapped_column(BigInteger, nullable=False, default=1, server_default="1")
