"""Marketing experiments: experiments, variants, forced RLS, beat discovery function."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261231_0028"
down_revision: str | None = "20261231_0026"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
WORKSPACE_FK = ["tenant_id", "workspace_id"]
WORKSPACE_REF = ["workspaces.tenant_id", "workspaces.id"]


def _policies(table: str, *, owner_access: bool = False) -> None:
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )
    if owner_access:
        # Lets the SECURITY DEFINER discovery function (identifiers only) read across tenants.
        op.execute(
            f'CREATE POLICY "{table}_owner_admin" ON "{table}" FOR SELECT TO CURRENT_USER '
            "USING (true)"
        )


def upgrade() -> None:
    op.create_table(
        "experiments",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("product_id", sa.Uuid()),
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column("hypothesis", sa.Text(), nullable=False),
        sa.Column("metric", sa.String(40), nullable=False),
        sa.Column("goal_name", sa.String(64)),
        sa.Column("alpha", sa.Float(), server_default="0.05", nullable=False),
        sa.Column("min_sample", sa.Integer(), nullable=False),
        sa.Column("stop_rule", sa.String(12), server_default="end_date", nullable=False),
        sa.Column("starts_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ends_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("status", sa.String(20), server_default="draft", nullable=False),
        sa.Column("origin", sa.String(10), server_default="human", nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True)),
        sa.Column("ready_at", sa.DateTime(timezone=True)),
        sa.Column("ready_reason", sa.String(40)),
        sa.Column("stopped_at", sa.DateTime(timezone=True)),
        sa.Column("concluded_at", sa.DateTime(timezone=True)),
        sa.Column("result_snapshot", postgresql.JSONB()),
        sa.Column("conclusion_decision", sa.String(16)),
        sa.Column("conclusion_variant_id", sa.Uuid()),
        sa.Column("conclusion_note", sa.Text()),
        sa.Column("concluded_by", sa.Uuid()),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column("last_mutation_key", sa.String(160)),
        sa.Column("created_by", sa.Uuid(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "status IN ('draft', 'running', 'ready_to_conclude', 'stopped', 'concluded')",
            name="ck_experiments_status",
        ),
        sa.CheckConstraint(
            "metric IN ('link_clicks', 'landing_conversion_rate', 'email_click_rate', "
            "'email_open_rate')",
            name="ck_experiments_metric",
        ),
        sa.CheckConstraint("stop_rule IN ('end_date', 'min_sample')", name="ck_experiments_rule"),
        sa.CheckConstraint("origin IN ('human', 'agent')", name="ck_experiments_origin"),
        sa.CheckConstraint("alpha > 0 AND alpha <= 0.2", name="ck_experiments_alpha"),
        sa.CheckConstraint("min_sample >= 20", name="ck_experiments_min_sample"),
        sa.CheckConstraint("ends_at > starts_at", name="ck_experiments_window"),
        sa.CheckConstraint(
            "conclusion_decision IS NULL OR conclusion_decision IN "
            "('adopt_winner', 'keep_control', 'inconclusive')",
            name="ck_experiments_decision",
        ),
        sa.ForeignKeyConstraint(
            WORKSPACE_FK, WORKSPACE_REF, name="fk_experiments_tenant_workspace", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id", "product_id"],
            ["products.tenant_id", "products.workspace_id", "products.id"],
            name="fk_experiments_product",
            ondelete="SET NULL (product_id)",
        ),
        sa.ForeignKeyConstraint(["created_by"], ["platform_users.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["concluded_by"], ["platform_users.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id", name="pk_experiments"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_experiments_tenant_id"),
        sa.UniqueConstraint(
            "tenant_id", "idempotency_key", name="uq_experiments_tenant_idempotency"
        ),
    )
    op.create_index("ix_experiments_workspace_status", "experiments", [*WORKSPACE_FK, "status"])
    op.create_index(
        "ix_experiments_running",
        "experiments",
        ["status", "ends_at"],
        postgresql_where=sa.text("status = 'running'"),
    )

    op.create_table(
        "experiment_variants",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("experiment_id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(80), nullable=False),
        sa.Column("is_control", sa.Boolean(), server_default=sa.false(), nullable=False),
        # Opaque references to artifacts owned by other modules (verified on write, no foreign
        # keys so that deleting an artifact never destroys experiment evidence).
        sa.Column("artifact_kind", sa.String(20), nullable=False),
        sa.Column("artifact_id", sa.Uuid(), nullable=False),
        sa.Column("position", sa.SmallInteger(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "artifact_kind IN ('tracked_link', 'publication', 'content_asset', 'email_campaign')",
            name="ck_experiment_variants_kind",
        ),
        sa.ForeignKeyConstraint(
            WORKSPACE_FK,
            WORKSPACE_REF,
            name="fk_experiment_variants_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "experiment_id"],
            ["experiments.tenant_id", "experiments.id"],
            name="fk_experiment_variants_tenant_experiment",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_experiment_variants"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_experiment_variants_tenant_id"),
        sa.UniqueConstraint("experiment_id", "name", name="uq_experiment_variants_name"),
        sa.UniqueConstraint(
            "experiment_id",
            "artifact_kind",
            "artifact_id",
            name="uq_experiment_variants_artifact",
        ),
    )
    op.execute(
        "CREATE UNIQUE INDEX uq_experiment_variants_control ON experiment_variants "
        "(experiment_id) WHERE is_control"
    )

    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON experiments TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON experiment_variants TO aura_runtime")
    _policies("experiments", owner_access=True)
    _policies("experiment_variants")

    op.execute(
        """
        CREATE FUNCTION due_experiments(p_limit integer)
        RETURNS TABLE(experiment_id uuid, tenant_id uuid, workspace_id uuid)
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT e.id, e.tenant_id, e.workspace_id FROM experiments e
            WHERE e.status = 'running' AND e.starts_at <= now()
            ORDER BY e.ends_at LIMIT least(greatest(p_limit, 1), 2000)
        $$
        """
    )
    op.execute("REVOKE ALL ON FUNCTION due_experiments(integer) FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION due_experiments(integer) TO aura_runtime")


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS due_experiments(integer)")
    op.drop_table("experiment_variants")
    op.drop_table("experiments")
