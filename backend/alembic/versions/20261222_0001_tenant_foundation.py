"""Create the tenant foundation and forced row-level security policies."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261222_0001"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "current_setting('aura.tenant_id', true)::uuid"


def _enable_tenant_rls(table: str, predicate: str) -> None:
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )


def upgrade() -> None:
    op.execute(
        """
        DO $$
        BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aura_runtime') THEN
                CREATE ROLE aura_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
                    NOINHERIT NOREPLICATION NOBYPASSRLS;
            END IF;
        END
        $$
        """
    )

    record_status = postgresql.ENUM("active", "suspended", name="record_status", create_type=False)
    membership_status = postgresql.ENUM(
        "invited", "active", "suspended", name="membership_status", create_type=False
    )
    record_status.create(op.get_bind(), checkfirst=True)
    membership_status.create(op.get_bind(), checkfirst=True)

    op.create_table(
        "platform_users",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("identity_subject", sa.String(255), nullable=False),
        sa.Column("email_normalized", sa.String(320), nullable=False),
        sa.Column("display_name", sa.String(160), nullable=False),
        sa.Column("status", record_status, server_default="active", nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.PrimaryKeyConstraint("id", name="pk_platform_users"),
        sa.UniqueConstraint("identity_subject", name="uq_platform_users_identity_subject"),
        sa.UniqueConstraint("email_normalized", name="uq_platform_users_email_normalized"),
    )
    op.create_table(
        "organizations",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("slug", sa.String(80), nullable=False),
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column("status", record_status, server_default="active", nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint("slug = lower(slug)", name="slug_lowercase"),
        sa.CheckConstraint("char_length(slug) >= 3", name="slug_min_length"),
        sa.PrimaryKeyConstraint("id", name="pk_organizations"),
        sa.UniqueConstraint("slug", name="uq_organizations_slug"),
    )
    op.create_table(
        "workspaces",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("slug", sa.String(80), nullable=False),
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column("status", record_status, server_default="active", nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint("slug = lower(slug)", name="slug_lowercase"),
        sa.CheckConstraint("char_length(slug) >= 2", name="slug_min_length"),
        sa.ForeignKeyConstraint(
            ["tenant_id"],
            ["organizations.id"],
            name="fk_workspaces_tenant_id_organizations",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_workspaces"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_workspaces_tenant_id_id"),
        sa.UniqueConstraint("tenant_id", "slug", name="uq_workspaces_tenant_id_slug"),
    )
    op.create_index("ix_workspaces_tenant_status", "workspaces", ["tenant_id", "status"])
    op.create_table(
        "memberships",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("status", membership_status, server_default="invited", nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_memberships_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["platform_users.id"],
            name="fk_memberships_user_id_platform_users",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_memberships"),
        sa.UniqueConstraint(
            "tenant_id", "workspace_id", "user_id", name="uq_memberships_scope_user"
        ),
    )
    op.create_index("ix_memberships_tenant_user", "memberships", ["tenant_id", "user_id"])
    op.create_index("ix_memberships_tenant_status", "memberships", ["tenant_id", "status"])

    op.execute("GRANT USAGE ON SCHEMA public TO aura_runtime")
    op.execute(
        "GRANT SELECT, INSERT, UPDATE, DELETE ON organizations, workspaces, memberships "
        "TO aura_runtime"
    )
    _enable_tenant_rls("organizations", f"id = {TENANT_EXPRESSION}")
    _enable_tenant_rls("workspaces", f"tenant_id = {TENANT_EXPRESSION}")
    _enable_tenant_rls("memberships", f"tenant_id = {TENANT_EXPRESSION}")


def downgrade() -> None:
    for table in ("memberships", "workspaces", "organizations"):
        op.execute(f'DROP POLICY IF EXISTS "{table}_tenant_isolation" ON "{table}"')
    op.drop_index("ix_memberships_tenant_status", table_name="memberships")
    op.drop_index("ix_memberships_tenant_user", table_name="memberships")
    op.drop_table("memberships")
    op.drop_index("ix_workspaces_tenant_status", table_name="workspaces")
    op.drop_table("workspaces")
    op.drop_table("organizations")
    op.drop_table("platform_users")
    postgresql.ENUM(name="membership_status").drop(op.get_bind(), checkfirst=True)
    postgresql.ENUM(name="record_status").drop(op.get_bind(), checkfirst=True)
