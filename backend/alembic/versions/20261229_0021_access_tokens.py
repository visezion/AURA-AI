"""Personal access tokens (workspace scoped) for external agents and the MCP server.

* ``access_tokens`` is tenant-owned with forced RLS. Only an HMAC-SHA256 digest of the secret is
  stored (``token_hash``) together with the id of the key it was derived from (``key_id``).
* ``resolve_access_token`` / ``touch_access_token`` are narrow SECURITY DEFINER lookups used
  before a tenant context exists (the bearer token is the only thing the caller presents).
* ``audit_events.via_token_id`` records the token an action was performed with.
* ``content_assets.provenance`` records where externally authored text came from.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261229_0021"
down_revision: str | None = "20261228_0020"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"


def upgrade() -> None:
    op.create_table(
        "access_tokens",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("created_by_user_id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(80), nullable=False),
        sa.Column("role", sa.String(10), nullable=False),
        sa.Column("scopes", postgresql.JSONB(), nullable=False),
        sa.Column("key_id", sa.String(64), nullable=False),
        sa.Column("token_hash", sa.LargeBinary(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("revoked_at", sa.DateTime(timezone=True)),
        sa.Column("revoked_by_user_id", sa.Uuid()),
        sa.Column("last_used_at", sa.DateTime(timezone=True)),
        sa.Column("last_used_ip", sa.String(45)),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint("role IN ('viewer', 'operator', 'admin')", name="ck_access_tokens_role"),
        sa.CheckConstraint("jsonb_typeof(scopes) = 'array'", name="ck_access_tokens_scopes"),
        sa.CheckConstraint("length(token_hash) = 32", name="ck_access_tokens_hash_length"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_access_tokens_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(["created_by_user_id"], ["platform_users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id", name="pk_access_tokens"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_access_tokens_tenant_id"),
    )
    op.create_index(
        "ix_access_tokens_workspace_user",
        "access_tokens",
        ["tenant_id", "workspace_id", "created_by_user_id"],
    )
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute('ALTER TABLE "access_tokens" ENABLE ROW LEVEL SECURITY')
    op.execute('ALTER TABLE "access_tokens" FORCE ROW LEVEL SECURITY')
    op.execute(
        'CREATE POLICY "access_tokens_tenant_isolation" ON "access_tokens" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )
    # The narrow lookups below run as the table owner before any tenant context exists.
    op.execute(
        'CREATE POLICY "access_tokens_owner_lookup" ON "access_tokens" FOR ALL TO CURRENT_USER '
        "USING (true) WITH CHECK (true)"
    )
    op.execute("GRANT SELECT, INSERT, UPDATE ON access_tokens TO aura_runtime")

    op.execute(
        """
        CREATE FUNCTION resolve_access_token(p_id uuid)
        RETURNS TABLE(
            id uuid, tenant_id uuid, workspace_id uuid, user_id uuid, issuer text,
            subject text, user_active boolean, name text, role text, scopes jsonb,
            key_id text, token_hash bytea, expires_at timestamptz, revoked_at timestamptz
        )
        LANGUAGE sql
        STABLE
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT t.id, t.tenant_id, t.workspace_id, u.id, u.identity_issuer,
                   u.identity_subject, u.status = 'active'::record_status, t.name::text,
                   t.role::text, t.scopes, t.key_id::text, t.token_hash, t.expires_at,
                   t.revoked_at
            FROM access_tokens t JOIN platform_users u ON u.id = t.created_by_user_id
            WHERE t.id = p_id
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION touch_access_token(p_id uuid, p_ip text)
        RETURNS void
        LANGUAGE sql
        VOLATILE
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            UPDATE access_tokens SET last_used_at = now(), last_used_ip = left(p_ip, 45)
            WHERE id = p_id
              AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds')
        $$
        """
    )
    for signature in ("resolve_access_token(uuid)", "touch_access_token(uuid, text)"):
        op.execute(f"REVOKE ALL ON FUNCTION {signature} FROM PUBLIC")
        op.execute(f"GRANT EXECUTE ON FUNCTION {signature} TO aura_runtime")

    op.add_column("audit_events", sa.Column("via_token_id", sa.Uuid()))
    op.add_column("content_assets", sa.Column("provenance", sa.String(200)))


def downgrade() -> None:
    op.drop_column("content_assets", "provenance")
    op.drop_column("audit_events", "via_token_id")
    op.execute("DROP FUNCTION IF EXISTS touch_access_token(uuid, text)")
    op.execute("DROP FUNCTION IF EXISTS resolve_access_token(uuid)")
    op.execute('DROP POLICY IF EXISTS "access_tokens_owner_lookup" ON "access_tokens"')
    op.execute('DROP POLICY IF EXISTS "access_tokens_tenant_isolation" ON "access_tokens"')
    op.drop_index("ix_access_tokens_workspace_user", table_name="access_tokens")
    op.drop_table("access_tokens")
