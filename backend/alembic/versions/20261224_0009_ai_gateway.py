"""AI Gateway: provider configs, tenant AI policy, agent routes and the request ledger."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261224_0009"
down_revision: str | None = "20261223_0006"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
BILLING_MODES = "('local_no_incremental_cost', 'prepaid_allowance', 'pay_as_you_go', 'unknown')"
TABLES = ("ai_provider_configs", "ai_policy", "ai_agent_routes", "ai_requests")


def _enable_rls(table: str) -> None:
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )


def _timestamps() -> list[sa.Column]:
    return [
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    ]


def upgrade() -> None:
    op.create_table(
        "ai_provider_configs",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("connector_type", sa.String(40), nullable=False),
        sa.Column("display_name", sa.String(120), nullable=False),
        sa.Column("base_url", sa.String(500)),
        sa.Column("credential_ref", sa.String(120)),
        sa.Column("billing_mode", sa.String(40), nullable=False),
        sa.Column("locality", sa.String(10), nullable=False),
        sa.Column("allowed_classifications", postgresql.JSONB(), nullable=False),
        sa.Column("models", postgresql.JSONB(), server_default="[]", nullable=False),
        sa.Column("allowance_remaining", sa.Numeric(18, 4)),
        sa.Column("allowance_verified_at", sa.DateTime(timezone=True)),
        sa.Column("enabled", sa.Boolean(), server_default=sa.true(), nullable=False),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column("last_health_status", sa.String(20)),
        sa.Column("last_health_at", sa.DateTime(timezone=True)),
        *_timestamps(),
        sa.CheckConstraint(
            f"billing_mode IN {BILLING_MODES}", name="ck_ai_provider_configs_billing"
        ),
        sa.CheckConstraint(
            "locality IN ('local', 'remote')", name="ck_ai_provider_configs_locality"
        ),
        sa.CheckConstraint(
            "jsonb_typeof(allowed_classifications) = 'array'",
            name="ck_ai_provider_configs_classifications_array",
        ),
        sa.CheckConstraint(
            "jsonb_typeof(models) = 'array'", name="ck_ai_provider_configs_models_array"
        ),
        sa.CheckConstraint("version > 0", name="ck_ai_provider_configs_positive_version"),
        sa.ForeignKeyConstraint(
            ["tenant_id"],
            ["organizations.id"],
            name="fk_ai_provider_configs_tenant_id_organizations",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_ai_provider_configs"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_ai_provider_configs_tenant_id_id"),
        sa.UniqueConstraint("tenant_id", "display_name", name="uq_ai_provider_configs_tenant_name"),
        sa.UniqueConstraint(
            "tenant_id", "idempotency_key", name="uq_ai_provider_configs_tenant_idempotency"
        ),
    )
    op.create_table(
        "ai_policy",
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("zero_cost_mode", sa.Boolean(), server_default=sa.true(), nullable=False),
        sa.Column(
            "allowed_classifications",
            postgresql.JSONB(),
            server_default='["public", "internal"]',
            nullable=False,
        ),
        sa.Column("redact_emails", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        *_timestamps(),
        sa.CheckConstraint(
            "jsonb_typeof(allowed_classifications) = 'array'",
            name="ck_ai_policy_classifications_array",
        ),
        sa.CheckConstraint("version > 0", name="ck_ai_policy_positive_version"),
        sa.ForeignKeyConstraint(
            ["tenant_id"],
            ["organizations.id"],
            name="fk_ai_policy_tenant_id_organizations",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("tenant_id", name="pk_ai_policy"),
    )
    op.create_table(
        "ai_agent_routes",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("agent_key", sa.String(80), nullable=False),
        sa.Column("provider_config_id", sa.Uuid(), nullable=False),
        sa.Column("model", sa.String(200)),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        *_timestamps(),
        sa.CheckConstraint("version > 0", name="ck_ai_agent_routes_positive_version"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "provider_config_id"],
            ["ai_provider_configs.tenant_id", "ai_provider_configs.id"],
            name="fk_ai_agent_routes_tenant_provider",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_ai_agent_routes"),
        sa.UniqueConstraint("tenant_id", "agent_key", name="uq_ai_agent_routes_tenant_agent"),
    )
    op.create_table(
        "ai_requests",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("actor_user_id", sa.Uuid(), nullable=False),
        sa.Column("idempotency_key", sa.String(120), nullable=False),
        sa.Column("request_hash", sa.String(64), nullable=False),
        sa.Column("prompt_hash", sa.String(64), nullable=False),
        sa.Column("response_hash", sa.String(64)),
        sa.Column("agent_key", sa.String(80), nullable=False),
        sa.Column("task_class", sa.String(80), nullable=False),
        sa.Column("data_classification", sa.String(20), nullable=False),
        sa.Column("outcome", sa.String(20), server_default="pending", nullable=False),
        sa.Column("error_kind", sa.String(40)),
        sa.Column("provider_config_id", sa.Uuid()),
        sa.Column("connector_type", sa.String(40)),
        sa.Column("model", sa.String(200)),
        sa.Column("input_tokens", sa.Integer(), server_default="0", nullable=False),
        sa.Column("output_tokens", sa.Integer(), server_default="0", nullable=False),
        sa.Column("cost_estimate_usd", sa.Numeric(18, 8)),
        sa.Column("cost_certain", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column("latency_ms", sa.Integer()),
        sa.Column("route_explanation", postgresql.JSONB()),
        *_timestamps(),
        sa.CheckConstraint(
            "outcome IN ('pending', 'succeeded', 'failed', 'blocked')",
            name="ck_ai_requests_outcome",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_ai_requests_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(["actor_user_id"], ["platform_users.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id", name="pk_ai_requests"),
        sa.UniqueConstraint(
            "tenant_id", "idempotency_key", name="uq_ai_requests_tenant_idempotency"
        ),
    )
    op.create_index(
        "ix_ai_requests_tenant_provider_created",
        "ai_requests",
        ["tenant_id", "provider_config_id", "created_at"],
    )

    op.execute(
        "GRANT SELECT, INSERT, UPDATE, DELETE ON ai_provider_configs, ai_policy, "
        "ai_agent_routes TO aura_runtime"
    )
    op.execute("GRANT SELECT, INSERT, UPDATE ON ai_requests TO aura_runtime")
    for table in TABLES:
        _enable_rls(table)


def downgrade() -> None:
    for table in reversed(TABLES):
        op.execute(f'DROP POLICY IF EXISTS "{table}_tenant_isolation" ON "{table}"')
    op.drop_index("ix_ai_requests_tenant_provider_created", table_name="ai_requests")
    for table in reversed(TABLES):
        op.drop_table(table)
