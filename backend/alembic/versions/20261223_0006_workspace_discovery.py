"""Expose only active memberships to the verified application identity."""

from collections.abc import Sequence

from alembic import op

revision: str = "20261223_0006"
down_revision: str | None = "20261223_0005"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        """
        CREATE FUNCTION list_identity_workspaces(p_issuer text, p_subject text)
        RETURNS TABLE(tenant_id uuid, tenant_name text, workspace_id uuid,
                      workspace_name text, membership_role text)
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT m.tenant_id, o.name::text, m.workspace_id, w.name::text, m.role::text
            FROM platform_users u
            JOIN memberships m ON m.user_id = u.id
            JOIN organizations o ON o.id = m.tenant_id
            JOIN workspaces w ON w.id = m.workspace_id AND w.tenant_id = m.tenant_id
            WHERE u.identity_issuer = p_issuer AND u.identity_subject = p_subject
              AND u.status = 'active' AND m.status = 'active'
              AND o.status = 'active' AND w.status = 'active'
            ORDER BY o.name, w.name, m.workspace_id
            LIMIT 100
        $$
        """
    )
    op.execute("REVOKE ALL ON FUNCTION list_identity_workspaces(text, text) FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION list_identity_workspaces(text, text) TO aura_runtime")


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS list_identity_workspaces(text, text)")
