"""Campaigns, content plan slots, automation policies, cycle log and the due-campaign sweeper."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261226_0014"
down_revision: str | None = "20261225_0013"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
TABLES = ("campaigns", "campaign_plans", "automation_policies", "campaign_cycles")


def _enable_rls(table: str, *, owner_access: bool = False) -> None:
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )
    if owner_access:
        # Cross-tenant access for the owner/migration role only (the SECURITY DEFINER sweeper).
        op.execute(
            f'CREATE POLICY "{table}_owner_admin" ON "{table}" FOR ALL TO CURRENT_USER '
            "USING (true) WITH CHECK (true)"
        )


def _scope() -> list[sa.Column]:
    return [
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
    ]


def _stamps() -> list[sa.Column]:
    return [
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    ]


def _ws_fk(table: str) -> sa.ForeignKeyConstraint:
    return sa.ForeignKeyConstraint(
        ["tenant_id", "workspace_id"],
        ["workspaces.tenant_id", "workspaces.id"],
        name=f"fk_{table}_tenant_workspace",
        ondelete="CASCADE",
    )


def _campaign_fk(table: str) -> sa.ForeignKeyConstraint:
    return sa.ForeignKeyConstraint(
        ["tenant_id", "workspace_id", "campaign_id"],
        ["campaigns.tenant_id", "campaigns.workspace_id", "campaigns.id"],
        name=f"fk_{table}_campaign",
        ondelete="CASCADE",
    )


def upgrade() -> None:
    jsonb = postgresql.JSONB
    op.create_table(
        "campaigns",
        *_scope(),
        sa.Column("product_id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column("objective", sa.String(16), nullable=False),
        sa.Column("status", sa.String(16), server_default="draft", nullable=False),
        sa.Column("start_date", sa.Date(), nullable=False),
        sa.Column("end_date", sa.Date(), nullable=True),
        sa.Column("channels", jsonb(), server_default="[]", nullable=False),
        sa.Column("cadence", jsonb(), server_default="{}", nullable=False),
        sa.Column("audience_notes", sa.String(2000), nullable=True),
        sa.Column("key_messages", jsonb(), server_default="[]", nullable=False),
        sa.Column("themes", jsonb(), server_default="[]", nullable=False),
        sa.Column("success_metrics", jsonb(), server_default="{}", nullable=False),
        sa.Column("budget_cents", sa.Integer(), server_default="0", nullable=False),
        sa.Column("strategy", jsonb(), nullable=True),
        sa.Column("strategy_run_id", sa.Uuid(), nullable=True),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column("owner_user_id", sa.Uuid(), nullable=False),
        sa.Column("owner_issuer", sa.String(500), nullable=False),
        sa.Column("owner_subject", sa.String(500), nullable=False),
        sa.Column("consecutive_failures", sa.Integer(), server_default="0", nullable=False),
        sa.Column("qa_fail_count", sa.Integer(), server_default="0", nullable=False),
        sa.Column("paused_reason", sa.String(80), nullable=True),
        sa.Column("cycle_interval_minutes", sa.Integer(), server_default="60", nullable=False),
        sa.Column("next_cycle_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_cycle_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        *_stamps(),
        sa.CheckConstraint(
            "objective IN ('awareness','traffic','signups','engagement','launch')",
            name="ck_campaigns_objective",
        ),
        sa.CheckConstraint(
            "status IN ('draft','active','paused','completed','archived')",
            name="ck_campaigns_status",
        ),
        sa.CheckConstraint("budget_cents = 0", name="ck_campaigns_zero_budget"),
        sa.CheckConstraint("end_date IS NULL OR end_date >= start_date", name="ck_campaigns_dates"),
        sa.CheckConstraint("jsonb_typeof(channels) = 'array'", name="ck_campaigns_channels"),
        sa.CheckConstraint("jsonb_typeof(cadence) = 'object'", name="ck_campaigns_cadence"),
        sa.CheckConstraint("jsonb_typeof(key_messages) = 'array'", name="ck_campaigns_messages"),
        sa.CheckConstraint("jsonb_typeof(themes) = 'array'", name="ck_campaigns_themes"),
        sa.CheckConstraint("jsonb_typeof(success_metrics) = 'object'", name="ck_campaigns_metrics"),
        _ws_fk("campaigns"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id", "product_id"],
            ["products.tenant_id", "products.workspace_id", "products.id"],
            name="fk_campaigns_product",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_campaigns"),
        sa.UniqueConstraint("tenant_id", "workspace_id", "id", name="uq_campaigns_scope_id"),
        sa.UniqueConstraint("tenant_id", "idempotency_key", name="uq_campaigns_idempotency"),
    )
    op.create_index(
        "ix_campaigns_scope_status", "campaigns", ["tenant_id", "workspace_id", "status"]
    )
    op.create_index(
        "ix_campaigns_due",
        "campaigns",
        ["next_cycle_at"],
        postgresql_where=sa.text("status = 'active'"),
    )

    op.create_table(
        "campaign_plans",
        *_scope(),
        sa.Column("campaign_id", sa.Uuid(), nullable=False),
        sa.Column("channel", sa.String(16), nullable=False),
        sa.Column("planned_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("format", sa.String(16), nullable=False),
        sa.Column("theme", sa.String(120), nullable=False),
        sa.Column("status", sa.String(16), server_default="planned", nullable=False),
        sa.Column("agent_run_id", sa.Uuid(), nullable=True),
        sa.Column("generation_seq", sa.Integer(), server_default="0", nullable=False),
        sa.Column("attempts", sa.Integer(), server_default="0", nullable=False),
        sa.Column("content_asset_id", sa.Uuid(), nullable=True),
        sa.Column("publication_id", sa.Uuid(), nullable=True),
        sa.Column("error_code", sa.String(80), nullable=True),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        *_stamps(),
        sa.CheckConstraint(
            "status IN ('planned','drafted','approved','scheduled','published','skipped')",
            name="ck_campaign_plans_status",
        ),
        _ws_fk("campaign_plans"),
        _campaign_fk("campaign_plans"),
        sa.PrimaryKeyConstraint("id", name="pk_campaign_plans"),
        sa.UniqueConstraint("tenant_id", "workspace_id", "id", name="uq_campaign_plans_scope_id"),
        # Idempotency per (campaign, slot): a slot is identified by channel and planned time.
        sa.UniqueConstraint(
            "tenant_id", "campaign_id", "channel", "planned_at", name="uq_campaign_plans_slot"
        ),
    )
    op.create_index(
        "ix_campaign_plans_campaign_time",
        "campaign_plans",
        ["tenant_id", "campaign_id", "planned_at"],
    )

    op.create_table(
        "automation_policies",
        *_scope(),
        sa.Column("campaign_id", sa.Uuid(), nullable=False),
        sa.Column("autonomy_level", sa.String(16), server_default="assisted", nullable=False),
        sa.Column("daily_cap_per_channel", sa.Integer(), server_default="3", nullable=False),
        sa.Column("allowed_channels", jsonb(), server_default="[]", nullable=False),
        sa.Column("qa_fail_threshold", sa.Integer(), server_default="3", nullable=False),
        sa.Column("max_consecutive_failures", sa.Integer(), server_default="3", nullable=False),
        sa.Column("lookahead_days", sa.Integer(), server_default="7", nullable=False),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        *_stamps(),
        sa.CheckConstraint(
            "autonomy_level IN ('manual','assisted','autopilot')", name="ck_automation_level"
        ),
        sa.CheckConstraint("daily_cap_per_channel BETWEEN 0 AND 20", name="ck_automation_cap"),
        sa.CheckConstraint("jsonb_typeof(allowed_channels) = 'array'", name="ck_automation_chan"),
        sa.CheckConstraint("lookahead_days BETWEEN 1 AND 30", name="ck_automation_lookahead"),
        _ws_fk("automation_policies"),
        _campaign_fk("automation_policies"),
        sa.PrimaryKeyConstraint("id", name="pk_automation_policies"),
        sa.UniqueConstraint("tenant_id", "campaign_id", name="uq_automation_policies_campaign"),
    )

    op.create_table(
        "campaign_cycles",
        *_scope(),
        sa.Column("campaign_id", sa.Uuid(), nullable=False),
        sa.Column("cycle_key", sa.String(160), nullable=False),
        sa.Column("outcome", sa.String(16), nullable=False),
        sa.Column("summary", jsonb(), server_default="{}", nullable=False),
        sa.Column("reasoning", jsonb(), server_default="[]", nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "outcome IN ('completed','skipped','failed','paused')", name="ck_campaign_cycles_out"
        ),
        _ws_fk("campaign_cycles"),
        _campaign_fk("campaign_cycles"),
        sa.PrimaryKeyConstraint("id", name="pk_campaign_cycles"),
        sa.UniqueConstraint("tenant_id", "campaign_id", "cycle_key", name="uq_campaign_cycles_key"),
    )

    op.execute("GRANT SELECT, INSERT, UPDATE ON campaigns, campaign_plans TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE ON automation_policies TO aura_runtime")
    op.execute("GRANT SELECT, INSERT ON campaign_cycles TO aura_runtime")
    _enable_rls("campaigns", owner_access=True)
    for table in TABLES[1:]:
        _enable_rls(table)

    # Cross-tenant discovery for the beat sweeper; returns identifiers only.
    op.execute(
        """
        CREATE FUNCTION due_campaigns(p_limit integer)
        RETURNS TABLE(campaign_id uuid, tenant_id uuid, workspace_id uuid, interval_minutes integer)
        LANGUAGE sql
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT c.id, c.tenant_id, c.workspace_id, c.cycle_interval_minutes FROM campaigns c
            WHERE c.status = 'active' AND (c.next_cycle_at IS NULL OR c.next_cycle_at <= now())
            ORDER BY c.next_cycle_at NULLS FIRST LIMIT least(greatest(p_limit, 1), 1000)
        $$
        """
    )
    op.execute("REVOKE ALL ON FUNCTION due_campaigns(integer) FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION due_campaigns(integer) TO aura_runtime")


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS due_campaigns(integer)")
    for table in reversed(TABLES):
        op.drop_table(table)
