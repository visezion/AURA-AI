"""Add stable OIDC identity mapping and baseline membership roles."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261222_0003"
down_revision: str | None = "20261222_0002"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    membership_role = postgresql.ENUM(
        "owner", "admin", "operator", "viewer", name="membership_role", create_type=False
    )
    membership_role.create(op.get_bind(), checkfirst=True)

    op.add_column("platform_users", sa.Column("identity_issuer", sa.String(500), nullable=True))
    op.execute("UPDATE platform_users SET identity_issuer = 'urn:aura:legacy'")
    op.alter_column("platform_users", "identity_issuer", nullable=False)
    op.drop_constraint("uq_platform_users_identity_subject", "platform_users", type_="unique")
    op.create_unique_constraint(
        "uq_platform_users_identity",
        "platform_users",
        ["identity_issuer", "identity_subject"],
    )
    op.add_column(
        "memberships",
        sa.Column("role", membership_role, server_default="viewer", nullable=False),
    )

    op.execute(
        """
        CREATE FUNCTION resolve_platform_user(p_issuer text, p_subject text)
        RETURNS TABLE(user_id uuid, is_active boolean)
        LANGUAGE sql
        STABLE
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT id, status = 'active'::record_status
            FROM platform_users
            WHERE identity_issuer = p_issuer AND identity_subject = p_subject
        $$
        """
    )
    op.execute("REVOKE ALL ON FUNCTION resolve_platform_user(text, text) FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION resolve_platform_user(text, text) TO aura_runtime")


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS resolve_platform_user(text, text)")
    op.drop_column("memberships", "role")
    op.drop_constraint("uq_platform_users_identity", "platform_users", type_="unique")
    op.create_unique_constraint(
        "uq_platform_users_identity_subject", "platform_users", ["identity_subject"]
    )
    op.drop_column("platform_users", "identity_issuer")
    postgresql.ENUM(name="membership_role").drop(op.get_bind(), checkfirst=True)
