"""Research: competitors, research runs, findings, finding sources and keyword ideas."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261226_0015"
down_revision: str | None = "20261225_0013"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
TABLES = ("competitors", "research_runs", "research_findings", "finding_sources", "keyword_ideas")


def _enable_rls(table: str) -> None:
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )


def _scope_columns() -> list[sa.Column]:
    return [
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
    ]


def _created() -> sa.Column:
    return sa.Column(
        "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
    )


def _updated() -> sa.Column:
    return sa.Column(
        "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
    )


def _workspace_fk(table: str) -> sa.ForeignKeyConstraint:
    return sa.ForeignKeyConstraint(
        ["tenant_id", "workspace_id"],
        ["workspaces.tenant_id", "workspaces.id"],
        name=f"fk_{table}_tenant_workspace",
        ondelete="CASCADE",
    )


def _scoped_fk(table: str, column: str, target: str) -> sa.ForeignKeyConstraint:
    return sa.ForeignKeyConstraint(
        ["tenant_id", "workspace_id", column],
        [f"{target}.tenant_id", f"{target}.workspace_id", f"{target}.id"],
        name=f"fk_{table}_{column}_{target}",
        ondelete="CASCADE",
    )


def _scope_unique(table: str) -> sa.UniqueConstraint:
    return sa.UniqueConstraint("tenant_id", "workspace_id", "id", name=f"uq_{table}_scope_id")


def upgrade() -> None:
    jsonb = postgresql.JSONB

    op.create_table(
        "competitors",
        *_scope_columns(),
        sa.Column("product_id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("website", sa.String(2048), nullable=False),
        sa.Column("notes", sa.String(2000), nullable=True),
        sa.Column("source", sa.String(16), server_default="manual", nullable=False),
        sa.Column("status", sa.String(16), server_default="active", nullable=False),
        sa.Column("created_by_user_id", sa.Uuid(), nullable=True),
        sa.Column("idempotency_key", sa.String(160), nullable=True),
        _created(),
        _updated(),
        sa.CheckConstraint("source IN ('manual','discovered')", name="ck_competitors_source"),
        sa.CheckConstraint(
            "status IN ('active','suggested','archived')", name="ck_competitors_status"
        ),
        _workspace_fk("competitors"),
        _scoped_fk("competitors", "product_id", "products"),
        sa.PrimaryKeyConstraint("id", name="pk_competitors"),
        _scope_unique("competitors"),
        sa.UniqueConstraint(
            "tenant_id", "workspace_id", "product_id", "website", name="uq_competitors_website"
        ),
        sa.UniqueConstraint("tenant_id", "idempotency_key", name="uq_competitors_idempotency"),
    )

    op.create_table(
        "research_runs",
        *_scope_columns(),
        sa.Column("product_id", sa.Uuid(), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("status", sa.String(16), server_default="queued", nullable=False),
        sa.Column("agent_run_id", sa.Uuid(), nullable=False),
        sa.Column("inputs", jsonb(), nullable=False),
        sa.Column("error_code", sa.String(80), nullable=True),
        sa.Column("findings_count", sa.Integer(), server_default="0", nullable=False),
        sa.Column("reservation_id", sa.Uuid(), nullable=True),
        sa.Column("requested_by_user_id", sa.Uuid(), nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        _created(),
        _updated(),
        sa.CheckConstraint(
            "kind IN ('market','audience','competitor','seo')", name="ck_research_runs_kind"
        ),
        sa.CheckConstraint(
            "status IN ('queued','running','succeeded','failed','blocked')",
            name="ck_research_runs_status",
        ),
        _workspace_fk("research_runs"),
        _scoped_fk("research_runs", "product_id", "products"),
        _scoped_fk("research_runs", "agent_run_id", "agent_runs"),
        sa.PrimaryKeyConstraint("id", name="pk_research_runs"),
        _scope_unique("research_runs"),
        sa.UniqueConstraint("tenant_id", "idempotency_key", name="uq_research_runs_idempotency"),
    )
    op.create_index(
        "ix_research_runs_product",
        "research_runs",
        ["tenant_id", "workspace_id", "product_id", "created_at"],
    )

    op.create_table(
        "research_findings",
        *_scope_columns(),
        sa.Column("product_id", sa.Uuid(), nullable=False),
        sa.Column("run_id", sa.Uuid(), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("title", sa.String(300), nullable=False),
        sa.Column("summary", sa.String(4000), nullable=False),
        sa.Column("details", jsonb(), server_default="{}", nullable=False),
        sa.Column("confidence", sa.String(8), nullable=False),
        sa.Column(
            "inferred_from_product_knowledge", sa.Boolean(), server_default="false", nullable=False
        ),  # fmt: skip
        _created(),
        sa.CheckConstraint(
            "kind IN ('market','audience','competitor','seo')", name="ck_research_findings_kind"
        ),
        sa.CheckConstraint(
            "confidence IN ('low','medium','high')", name="ck_research_findings_confidence"
        ),
        sa.CheckConstraint(
            "jsonb_typeof(details) = 'object'", name="ck_research_findings_details_object"
        ),
        _workspace_fk("research_findings"),
        _scoped_fk("research_findings", "product_id", "products"),
        _scoped_fk("research_findings", "run_id", "research_runs"),
        sa.PrimaryKeyConstraint("id", name="pk_research_findings"),
        _scope_unique("research_findings"),
    )
    op.create_index(
        "ix_research_findings_product",
        "research_findings",
        ["tenant_id", "workspace_id", "product_id", "kind", "created_at"],
    )

    op.create_table(
        "finding_sources",
        *_scope_columns(),
        sa.Column("finding_id", sa.Uuid(), nullable=False),
        sa.Column("url", sa.String(2048), nullable=False),
        sa.Column("title", sa.String(500), nullable=True),
        sa.Column("retrieved_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("quote", sa.String(1000), nullable=True),
        _created(),
        _workspace_fk("finding_sources"),
        _scoped_fk("finding_sources", "finding_id", "research_findings"),
        sa.PrimaryKeyConstraint("id", name="pk_finding_sources"),
    )
    op.create_index("ix_finding_sources_finding", "finding_sources", ["tenant_id", "finding_id"])

    op.create_table(
        "keyword_ideas",
        *_scope_columns(),
        sa.Column("product_id", sa.Uuid(), nullable=False),
        sa.Column("run_id", sa.Uuid(), nullable=False),
        sa.Column("keyword", sa.String(200), nullable=False),
        sa.Column("intent", sa.String(16), nullable=False),
        sa.Column("rationale", sa.String(1000), nullable=False),
        sa.Column("source_urls", jsonb(), server_default="[]", nullable=False),
        # Always NULL unless a real data source supplies it; never model-generated.
        sa.Column("search_volume", sa.Integer(), nullable=True),
        _created(),
        sa.CheckConstraint(
            "intent IN ('informational','commercial','navigational','transactional')",
            name="ck_keyword_ideas_intent",
        ),
        sa.CheckConstraint("jsonb_typeof(source_urls) = 'array'", name="ck_keyword_ideas_urls"),
        _workspace_fk("keyword_ideas"),
        _scoped_fk("keyword_ideas", "product_id", "products"),
        _scoped_fk("keyword_ideas", "run_id", "research_runs"),
        sa.PrimaryKeyConstraint("id", name="pk_keyword_ideas"),
        sa.UniqueConstraint("tenant_id", "run_id", "keyword", name="uq_keyword_ideas_run_keyword"),
    )
    op.create_index(
        "ix_keyword_ideas_product",
        "keyword_ideas",
        ["tenant_id", "workspace_id", "product_id", "created_at"],
    )

    for table in TABLES:
        _enable_rls(table)

    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON competitors TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE ON research_runs TO aura_runtime")
    op.execute(
        "GRANT SELECT, INSERT, DELETE ON research_findings, finding_sources, keyword_ideas "
        "TO aura_runtime"
    )


def downgrade() -> None:
    for table in reversed(TABLES):
        op.drop_table(table)
