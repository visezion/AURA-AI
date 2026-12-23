from datetime import datetime
from decimal import Decimal
from typing import Any
from uuid import UUID

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    Numeric,
    String,
    UniqueConstraint,
    Uuid,
    false,
    true,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, UUIDPrimaryKeyMixin


class AIProviderConfig(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "ai_provider_configs"
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_ai_provider_configs_tenant_id_id"),
        UniqueConstraint("tenant_id", "display_name", name="uq_ai_provider_configs_tenant_name"),
        UniqueConstraint(
            "tenant_id", "idempotency_key", name="uq_ai_provider_configs_tenant_idempotency"
        ),
        CheckConstraint(
            "billing_mode IN ('local_no_incremental_cost', 'prepaid_allowance', "
            "'pay_as_you_go', 'unknown')",
            name="billing",
        ),
        CheckConstraint("locality IN ('local', 'remote')", name="locality"),
        CheckConstraint(
            "jsonb_typeof(allowed_classifications) = 'array'", name="classifications_array"
        ),
        CheckConstraint("jsonb_typeof(models) = 'array'", name="models_array"),
        CheckConstraint("version > 0", name="positive_version"),
    )

    tenant_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False
    )
    connector_type: Mapped[str] = mapped_column(String(40), nullable=False)
    display_name: Mapped[str] = mapped_column(String(120), nullable=False)
    base_url: Mapped[str | None] = mapped_column(String(500))
    credential_ref: Mapped[str | None] = mapped_column(String(120))
    billing_mode: Mapped[str] = mapped_column(String(40), nullable=False)
    locality: Mapped[str] = mapped_column(String(10), nullable=False)
    allowed_classifications: Mapped[list[str]] = mapped_column(JSONB, nullable=False)
    models: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False, server_default="[]")
    allowance_remaining: Mapped[Decimal | None] = mapped_column(Numeric(18, 4))
    allowance_verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=true())
    version: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default="1")
    idempotency_key: Mapped[str] = mapped_column(String(160), nullable=False)
    last_health_status: Mapped[str | None] = mapped_column(String(20))
    last_health_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class AIPolicy(TimestampMixin, Base):
    __tablename__ = "ai_policy"
    __table_args__ = (
        CheckConstraint(
            "jsonb_typeof(allowed_classifications) = 'array'", name="classifications_array"
        ),
        CheckConstraint("version > 0", name="positive_version"),
    )

    tenant_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("organizations.id", ondelete="CASCADE"), primary_key=True
    )
    zero_cost_mode: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=true())
    allowed_classifications: Mapped[list[str]] = mapped_column(
        JSONB, nullable=False, server_default='["public", "internal"]'
    )
    redact_emails: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=false())
    version: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default="1")


class AIAgentRoute(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    __tablename__ = "ai_agent_routes"
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "provider_config_id"],
            ["ai_provider_configs.tenant_id", "ai_provider_configs.id"],
            name="fk_ai_agent_routes_tenant_provider",
            ondelete="CASCADE",
        ),
        UniqueConstraint("tenant_id", "agent_key", name="uq_ai_agent_routes_tenant_agent"),
        CheckConstraint("version > 0", name="positive_version"),
    )

    tenant_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    agent_key: Mapped[str] = mapped_column(String(80), nullable=False)
    provider_config_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    model: Mapped[str | None] = mapped_column(String(200))
    version: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default="1")


class AIRequest(UUIDPrimaryKeyMixin, TimestampMixin, Base):
    """Metadata-only ledger: hashes, tokens, route explanation. No prompt/response text."""

    __tablename__ = "ai_requests"
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_ai_requests_tenant_workspace",
            ondelete="CASCADE",
        ),
        UniqueConstraint("tenant_id", "idempotency_key", name="uq_ai_requests_tenant_idempotency"),
        CheckConstraint("outcome IN ('pending', 'succeeded', 'failed', 'blocked')", name="outcome"),
        Index(
            "ix_ai_requests_tenant_provider_created",
            "tenant_id",
            "provider_config_id",
            "created_at",
        ),
    )

    tenant_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    workspace_id: Mapped[UUID] = mapped_column(Uuid, nullable=False)
    actor_user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("platform_users.id", ondelete="RESTRICT"), nullable=False
    )
    idempotency_key: Mapped[str] = mapped_column(String(120), nullable=False)
    request_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    prompt_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    response_hash: Mapped[str | None] = mapped_column(String(64))
    agent_key: Mapped[str] = mapped_column(String(80), nullable=False)
    task_class: Mapped[str] = mapped_column(String(80), nullable=False)
    data_classification: Mapped[str] = mapped_column(String(20), nullable=False)
    outcome: Mapped[str] = mapped_column(String(20), nullable=False, server_default="pending")
    error_kind: Mapped[str | None] = mapped_column(String(40))
    provider_config_id: Mapped[UUID | None] = mapped_column(Uuid)
    connector_type: Mapped[str | None] = mapped_column(String(40))
    model: Mapped[str | None] = mapped_column(String(200))
    input_tokens: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    output_tokens: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    cost_estimate_usd: Mapped[Decimal | None] = mapped_column(Numeric(18, 8))
    cost_certain: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=false())
    latency_ms: Mapped[int | None] = mapped_column(Integer)
    route_explanation: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
