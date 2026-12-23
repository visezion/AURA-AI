"""Add organization/workspace/membership/product lifecycle storage."""
# ruff: noqa: S608 - SQL fragments are static column lists; all values are bound parameters.

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261224_0008"
down_revision: str | None = "20261224_0007"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"

PROVISION_FUNCTION = """
CREATE FUNCTION provision_platform_user(
    p_issuer text, p_subject text, p_email text, p_display_name text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
    v_id uuid;
BEGIN
    INSERT INTO platform_users
        (id, identity_issuer, identity_subject, email_normalized, display_name)
    VALUES (gen_random_uuid(), p_issuer, p_subject, lower(btrim(p_email)),
            left(btrim(p_display_name), 160))
    ON CONFLICT (identity_issuer, identity_subject) DO UPDATE
        SET display_name = EXCLUDED.display_name, updated_at = now()
        WHERE platform_users.status = 'active'
    RETURNING id INTO v_id;
    RETURN v_id;
END
$body$
"""


def _enable_rls(table: str) -> None:
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )


def _quote_literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def upgrade() -> None:
    op.execute("ALTER TYPE record_status ADD VALUE IF NOT EXISTS 'archived'")

    # Optimistic concurrency and request idempotency for lifecycle-managed records.
    op.add_column(
        "workspaces", sa.Column("version", sa.BigInteger(), server_default="1", nullable=False)
    )
    op.add_column("workspaces", sa.Column("idempotency_key", sa.String(160), nullable=True))
    op.create_unique_constraint(
        "uq_workspaces_tenant_idempotency", "workspaces", ["tenant_id", "idempotency_key"]
    )
    op.add_column(
        "memberships", sa.Column("version", sa.BigInteger(), server_default="1", nullable=False)
    )
    op.add_column("organizations", sa.Column("creation_user_id", sa.Uuid(), nullable=True))
    op.add_column(
        "organizations", sa.Column("creation_idempotency_key", sa.String(160), nullable=True)
    )
    op.create_index(
        "uq_organizations_creation_idempotency",
        "organizations",
        ["creation_user_id", "creation_idempotency_key"],
        unique=True,
        postgresql_where=sa.text("creation_user_id IS NOT NULL"),
    )
    op.create_unique_constraint(
        "uq_products_scope_id", "products", ["tenant_id", "workspace_id", "id"]
    )

    membership_role = postgresql.ENUM(
        "owner", "admin", "operator", "viewer", name="membership_role", create_type=False
    )
    op.create_table(
        "invitations",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("email_normalized", sa.String(320), nullable=False),
        sa.Column("role", membership_role, nullable=False),
        sa.Column("token_hash", sa.String(64), nullable=False),
        sa.Column("status", sa.String(16), server_default="pending", nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("invited_by_user_id", sa.Uuid(), nullable=False),
        sa.Column("accepted_by_user_id", sa.Uuid(), nullable=True),
        sa.Column("accepted_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "status IN ('pending', 'accepted', 'revoked')", name="ck_invitations_valid_status"
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_invitations_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["invited_by_user_id"],
            ["platform_users.id"],
            name="fk_invitations_invited_by_user_id_platform_users",
            ondelete="RESTRICT",
        ),
        sa.ForeignKeyConstraint(
            ["accepted_by_user_id"],
            ["platform_users.id"],
            name="fk_invitations_accepted_by_user_id_platform_users",
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_invitations"),
        sa.UniqueConstraint("token_hash", name="uq_invitations_token_hash"),
        sa.UniqueConstraint(
            "tenant_id", "idempotency_key", name="uq_invitations_tenant_idempotency"
        ),
    )
    op.create_index(
        "uq_invitations_pending_email",
        "invitations",
        ["tenant_id", "workspace_id", "email_normalized"],
        unique=True,
        postgresql_where=sa.text("status = 'pending'"),
    )
    op.create_table(
        "product_profiles",
        sa.Column("product_id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("website_url", sa.String(2048), nullable=True),
        sa.Column("value_proposition", sa.String(2000), nullable=True),
        sa.Column("target_audiences", postgresql.JSONB(), server_default="[]", nullable=False),
        sa.Column("tone", sa.String(200), nullable=True),
        sa.Column("languages", postgresql.JSONB(), server_default="[]", nullable=False),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint("version > 0", name="ck_product_profiles_positive_version"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id", "product_id"],
            ["products.tenant_id", "products.workspace_id", "products.id"],
            name="fk_product_profiles_scope_product",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("product_id", name="pk_product_profiles"),
    )
    op.create_index(
        "ix_product_profiles_tenant_workspace", "product_profiles", ["tenant_id", "workspace_id"]
    )

    op.execute(
        "GRANT SELECT, INSERT, UPDATE, DELETE ON invitations, product_profiles TO aura_runtime"
    )
    _enable_rls("invitations")
    _enable_rls("product_profiles")

    # Install the identity-provisioning function only when the login-hardening revision has
    # not already provided it (identical signature and semantics).
    op.execute(
        "DO $outer$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n "
        "ON n.oid = p.pronamespace WHERE n.nspname = 'public' "
        "AND p.proname = 'provision_platform_user') THEN EXECUTE "
        + _quote_literal(PROVISION_FUNCTION)
        + "; END IF; END $outer$"
    )

    op.execute(
        f"""
        CREATE FUNCTION list_tenant_members()
        RETURNS TABLE(membership_id uuid, user_id uuid, display_name text, email text,
                      role text, workspace_id uuid, status text, version bigint)
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT m.id, u.id, u.display_name::text, u.email_normalized::text, m.role::text,
                   m.workspace_id, m.status::text, m.version
            FROM memberships m JOIN platform_users u ON u.id = m.user_id
            WHERE m.tenant_id = {TENANT_EXPRESSION}
            ORDER BY u.display_name, m.id
            LIMIT 1000
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION lookup_invitation(p_token_hash text)
        RETURNS TABLE(id uuid, tenant_id uuid, workspace_id uuid)
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT i.id, i.tenant_id, i.workspace_id
            FROM invitations i
            JOIN workspaces w ON w.id = i.workspace_id AND w.tenant_id = i.tenant_id
            JOIN organizations o ON o.id = i.tenant_id
            WHERE i.token_hash = p_token_hash AND i.status = 'pending'
              AND i.expires_at > now() AND w.status = 'active' AND o.status = 'active'
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION lookup_org_creation(p_user_id uuid, p_key text)
        RETURNS uuid
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT id FROM organizations
            WHERE creation_user_id = p_user_id AND creation_idempotency_key = p_key
        $$
        """
    )
    for signature in (
        "provision_platform_user(text, text, text, text)",
        "list_tenant_members()",
        "lookup_invitation(text)",
        "lookup_org_creation(uuid, text)",
    ):
        op.execute(f"REVOKE ALL ON FUNCTION {signature} FROM PUBLIC")
        op.execute(f"GRANT EXECUTE ON FUNCTION {signature} TO aura_runtime")


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS lookup_org_creation(uuid, text)")
    op.execute("DROP FUNCTION IF EXISTS lookup_invitation(text)")
    op.execute("DROP FUNCTION IF EXISTS list_tenant_members()")
    # provision_platform_user is intentionally retained: another revision may own it.
    for table in ("product_profiles", "invitations"):
        op.execute(f'DROP POLICY IF EXISTS "{table}_tenant_isolation" ON "{table}"')
    op.drop_index("ix_product_profiles_tenant_workspace", table_name="product_profiles")
    op.drop_table("product_profiles")
    op.drop_index("uq_invitations_pending_email", table_name="invitations")
    op.drop_table("invitations")
    op.drop_constraint("uq_products_scope_id", "products", type_="unique")
    op.drop_index("uq_organizations_creation_idempotency", table_name="organizations")
    op.drop_column("organizations", "creation_idempotency_key")
    op.drop_column("organizations", "creation_user_id")
    op.drop_column("memberships", "version")
    op.drop_constraint("uq_workspaces_tenant_idempotency", "workspaces", type_="unique")
    op.drop_column("workspaces", "idempotency_key")
    op.drop_column("workspaces", "version")
    # The 'archived' record_status value cannot be removed from a PostgreSQL enum safely.
