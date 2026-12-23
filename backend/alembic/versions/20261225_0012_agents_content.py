"""Agent runtime (runs, steps) and content (assets, versions, claims, approvals, policy)."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261225_0012"
down_revision: str | None = "20261224_0010"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"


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
        "agent_runs",
        *_scope_columns(),
        sa.Column("agent_key", sa.String(80), nullable=False),
        sa.Column("profile_version", sa.Integer(), nullable=False),
        sa.Column("product_id", sa.Uuid(), nullable=False),
        sa.Column("input", jsonb(), nullable=False),
        sa.Column("status", sa.String(16), server_default="queued", nullable=False),
        sa.Column("error_code", sa.String(80), nullable=True),
        sa.Column("step_count", sa.Integer(), server_default="0", nullable=False),
        sa.Column("gateway_request_ids", jsonb(), server_default="[]", nullable=False),
        sa.Column("requested_by_user_id", sa.Uuid(), nullable=False),
        sa.Column("requester_issuer", sa.String(500), nullable=False),
        sa.Column("requester_subject", sa.String(500), nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        _created(),
        _updated(),
        sa.CheckConstraint(
            "status IN ('queued','running','succeeded','failed','blocked','cancelled')",
            name="ck_agent_runs_valid_status",
        ),
        sa.CheckConstraint("jsonb_typeof(gateway_request_ids) = 'array'", name="ck_agent_runs_ids"),
        _workspace_fk("agent_runs"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id", "product_id"],
            ["products.tenant_id", "products.workspace_id", "products.id"],
            name="fk_agent_runs_product",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_agent_runs"),
        _scope_unique("agent_runs"),
        sa.UniqueConstraint("tenant_id", "idempotency_key", name="uq_agent_runs_idempotency"),
    )
    op.create_index(
        "ix_agent_runs_scope_created", "agent_runs", ["tenant_id", "workspace_id", "created_at"]
    )

    op.create_table(
        "agent_steps",
        *_scope_columns(),
        sa.Column("run_id", sa.Uuid(), nullable=False),
        sa.Column("seq", sa.Integer(), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("tool_key", sa.String(80), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("error_code", sa.String(80), nullable=True),
        sa.Column("duration_ms", sa.Integer(), server_default="0", nullable=False),
        sa.Column("step_metadata", jsonb(), server_default="{}", nullable=False),
        _created(),
        sa.CheckConstraint(
            "kind IN ('tool','llm','validate','persist')", name="ck_agent_steps_kind"
        ),
        sa.CheckConstraint(
            "status IN ('succeeded','failed','blocked')", name="ck_agent_steps_status"
        ),
        _workspace_fk("agent_steps"),
        _scoped_fk("agent_steps", "run_id", "agent_runs"),
        sa.PrimaryKeyConstraint("id", name="pk_agent_steps"),
        sa.UniqueConstraint("tenant_id", "run_id", "seq", name="uq_agent_steps_run_seq"),
    )

    op.create_table(
        "content_assets",
        *_scope_columns(),
        sa.Column("product_id", sa.Uuid(), nullable=False),
        sa.Column("channel", sa.String(16), nullable=False),
        sa.Column("format", sa.String(16), nullable=False),
        sa.Column("status", sa.String(16), server_default="draft", nullable=False),
        sa.Column("current_version_id", sa.Uuid(), nullable=True),
        sa.Column("qa_status", sa.String(8), server_default="pending", nullable=False),
        sa.Column("title", sa.String(200), nullable=True),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column("created_by_run", sa.Uuid(), nullable=True),
        sa.Column("created_by_user_id", sa.Uuid(), nullable=True),
        sa.Column("scheduled_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("published_at", sa.DateTime(timezone=True), nullable=True),
        _created(),
        _updated(),
        sa.CheckConstraint(
            "channel IN ('mastodon','bluesky','blog','email','generic')",
            name="ck_content_assets_channel",
        ),
        sa.CheckConstraint(
            "format IN ('post','thread','article','newsletter')", name="ck_content_assets_format"
        ),
        sa.CheckConstraint(
            "status IN ('draft','in_review','approved','rejected','scheduled','published',"
            "'archived')",
            name="ck_content_assets_status",
        ),
        sa.CheckConstraint(
            "qa_status IN ('pending','pass','warn','fail')", name="ck_content_assets_qa_status"
        ),
        _workspace_fk("content_assets"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id", "product_id"],
            ["products.tenant_id", "products.workspace_id", "products.id"],
            name="fk_content_assets_product",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id", "created_by_run"],
            ["agent_runs.tenant_id", "agent_runs.workspace_id", "agent_runs.id"],
            name="fk_content_assets_run",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_content_assets"),
        _scope_unique("content_assets"),
    )
    op.create_index(
        "ix_content_assets_list",
        "content_assets",
        ["tenant_id", "workspace_id", "product_id", "updated_at", "id"],
    )

    op.create_table(
        "content_versions",
        *_scope_columns(),
        sa.Column("asset_id", sa.Uuid(), nullable=False),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(200), nullable=True),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("author_type", sa.String(8), nullable=False),
        sa.Column("author_id", sa.Uuid(), nullable=True),
        sa.Column("body_hash", sa.String(64), nullable=False),
        sa.Column("normalized_hash", sa.String(64), nullable=False),
        _created(),
        sa.CheckConstraint("author_type IN ('agent','user')", name="ck_content_versions_author"),
        sa.CheckConstraint("number > 0", name="ck_content_versions_number"),
        _workspace_fk("content_versions"),
        _scoped_fk("content_versions", "asset_id", "content_assets"),
        sa.PrimaryKeyConstraint("id", name="pk_content_versions"),
        _scope_unique("content_versions"),
        sa.UniqueConstraint("tenant_id", "asset_id", "number", name="uq_content_versions_number"),
    )
    op.create_foreign_key(
        "fk_content_assets_current_version",
        "content_assets",
        "content_versions",
        ["tenant_id", "workspace_id", "current_version_id"],
        ["tenant_id", "workspace_id", "id"],
    )

    op.create_table(
        "content_qa_results",
        *_scope_columns(),
        sa.Column("version_id", sa.Uuid(), nullable=False),
        sa.Column("status", sa.String(8), nullable=False),
        sa.Column("checks", jsonb(), nullable=False),
        sa.Column("policy_version", sa.String(40), nullable=False),
        _created(),
        _updated(),
        sa.CheckConstraint("status IN ('pass','warn','fail')", name="ck_content_qa_status"),
        _workspace_fk("content_qa_results"),
        _scoped_fk("content_qa_results", "version_id", "content_versions"),
        sa.PrimaryKeyConstraint("id", name="pk_content_qa_results"),
        sa.UniqueConstraint("tenant_id", "version_id", name="uq_content_qa_results_version"),
    )

    op.create_table(
        "content_claims",
        *_scope_columns(),
        sa.Column("version_id", sa.Uuid(), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        _created(),
        sa.CheckConstraint(
            "status IN ('supported','unsupported','needs_review')", name="ck_content_claims_status"
        ),
        _workspace_fk("content_claims"),
        _scoped_fk("content_claims", "version_id", "content_versions"),
        sa.PrimaryKeyConstraint("id", name="pk_content_claims"),
        _scope_unique("content_claims"),
    )

    op.create_table(
        "claim_evidence",
        *_scope_columns(),
        sa.Column("claim_id", sa.Uuid(), nullable=False),
        sa.Column("chunk_id", sa.Uuid(), nullable=False),
        sa.Column("source_uri", sa.String(2000), nullable=True),
        sa.Column("quote", sa.Text(), nullable=False),
        _created(),
        _workspace_fk("claim_evidence"),
        _scoped_fk("claim_evidence", "claim_id", "content_claims"),
        sa.PrimaryKeyConstraint("id", name="pk_claim_evidence"),
    )

    op.create_table(
        "approvals",
        *_scope_columns(),
        sa.Column("asset_id", sa.Uuid(), nullable=False),
        sa.Column("version_id", sa.Uuid(), nullable=False),
        sa.Column("decision", sa.String(16), nullable=False),
        sa.Column("actor_user_id", sa.Uuid(), nullable=False),
        sa.Column("actor_display", sa.String(160), nullable=False),
        sa.Column("note", sa.String(2000), nullable=True),
        _created(),
        sa.CheckConstraint("decision IN ('approved','rejected')", name="ck_approvals_decision"),
        _workspace_fk("approvals"),
        _scoped_fk("approvals", "asset_id", "content_assets"),
        _scoped_fk("approvals", "version_id", "content_versions"),
        sa.PrimaryKeyConstraint("id", name="pk_approvals"),
    )

    op.create_table(
        "policy_decisions",
        *_scope_columns(),
        sa.Column("subject_type", sa.String(40), nullable=False),
        sa.Column("subject_id", sa.Uuid(), nullable=False),
        sa.Column("policy_version", sa.String(60), nullable=False),
        sa.Column("decision", sa.String(8), nullable=False),
        sa.Column("reasons", jsonb(), nullable=False),
        _created(),
        sa.CheckConstraint("decision IN ('allow','deny')", name="ck_policy_decisions_decision"),
        _workspace_fk("policy_decisions"),
        sa.PrimaryKeyConstraint("id", name="pk_policy_decisions"),
    )
    op.create_index(
        "ix_policy_decisions_subject",
        "policy_decisions",
        ["tenant_id", "subject_type", "subject_id"],
    )

    op.create_table(
        "content_settings",
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("allow_self_approval", sa.Boolean(), server_default=sa.true(), nullable=False),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        _updated(),
        sa.ForeignKeyConstraint(
            ["tenant_id"],
            ["organizations.id"],
            name="fk_content_settings_tenant",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("tenant_id", name="pk_content_settings"),
    )

    for table in (
        "agent_runs",
        "agent_steps",
        "content_assets",
        "content_versions",
        "content_qa_results",
        "content_claims",
        "claim_evidence",
        "approvals",
        "policy_decisions",
        "content_settings",
    ):
        _enable_rls(table)

    # Least privilege: versions, claims, evidence, approvals and decisions are append-only.
    op.execute(
        "GRANT SELECT, INSERT, UPDATE ON agent_runs, content_assets, content_qa_results, "
        "content_settings TO aura_runtime"
    )
    op.execute(
        "GRANT SELECT, INSERT ON agent_steps, content_versions, content_claims, claim_evidence, "
        "approvals, policy_decisions TO aura_runtime"
    )


def downgrade() -> None:
    op.drop_constraint("fk_content_assets_current_version", "content_assets", type_="foreignkey")
    for table in (
        "content_settings",
        "policy_decisions",
        "approvals",
        "claim_evidence",
        "content_claims",
        "content_qa_results",
        "content_versions",
        "content_assets",
        "agent_steps",
        "agent_runs",
    ):
        op.drop_table(table)
