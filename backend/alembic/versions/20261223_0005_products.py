"""Create tenant products and append-only audit events."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261223_0005"
down_revision: str | None = "20261222_0004"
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


def upgrade() -> None:
    bind = op.get_bind()
    product_status = postgresql.ENUM("active", "archived", name="product_status", create_type=False)
    product_status.create(bind, checkfirst=True)

    op.create_table(
        "products",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("slug", sa.String(80), nullable=False),
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column("description", sa.String(1000)),
        sa.Column("status", product_status, nullable=False),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint("slug = lower(slug)", name="ck_products_slug_lowercase"),
        sa.CheckConstraint("char_length(slug) >= 2", name="ck_products_slug_min_length"),
        sa.CheckConstraint("version > 0", name="ck_products_positive_version"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_products_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_products"),
        sa.UniqueConstraint("tenant_id", "workspace_id", "slug", name="uq_products_scope_slug"),
        sa.UniqueConstraint(
            "tenant_id",
            "idempotency_key",
            name="uq_products_tenant_idempotency",
        ),
    )
    op.create_index(
        "ix_products_tenant_workspace_status",
        "products",
        ["tenant_id", "workspace_id", "status"],
    )
    op.create_table(
        "audit_events",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("actor_user_id", sa.Uuid(), nullable=False),
        sa.Column("action", sa.String(120), nullable=False),
        sa.Column("resource_type", sa.String(80), nullable=False),
        sa.Column("resource_id", sa.Uuid(), nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_audit_events_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(["actor_user_id"], ["platform_users.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id", name="pk_audit_events"),
        sa.UniqueConstraint(
            "tenant_id", "action", "idempotency_key", name="uq_audit_events_action_idempotency"
        ),
    )
    op.create_index("ix_audit_events_tenant_created", "audit_events", ["tenant_id", "created_at"])

    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON products TO aura_runtime")
    op.execute("GRANT SELECT, INSERT ON audit_events TO aura_runtime")
    _enable_rls("products")
    _enable_rls("audit_events")


def downgrade() -> None:
    for table in ("audit_events", "products"):
        op.execute(f'DROP POLICY IF EXISTS "{table}_tenant_isolation" ON "{table}"')
    op.drop_index("ix_audit_events_tenant_created", table_name="audit_events")
    op.drop_table("audit_events")
    op.drop_index("ix_products_tenant_workspace_status", table_name="products")
    op.drop_table("products")
    postgresql.ENUM(name="product_status").drop(op.get_bind(), checkfirst=True)
