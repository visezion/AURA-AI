"""Record that an organization was offered the bundled local AI brain, once.

``organizations.ai_bundled_brain_provisioned_at`` is the durable "already provisioned" marker for
the zero-click local brain (ADR-052). A column (not an audit event) is used because audit rows are
subject to retention purge, which would re-add a provider an admin had deliberately deleted.
``orgs_awaiting_bundled_brain`` is an identifiers-only discovery function (organizations that were
never provisioned and hold no AI provider), so the operator CLI and the beat sweep never need to
read across tenants directly.
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "20261231_0025"
down_revision: str | None = "20261231_0024"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "organizations",
        sa.Column("ai_bundled_brain_provisioned_at", sa.DateTime(timezone=True)),
    )
    op.execute(
        """
        CREATE FUNCTION orgs_awaiting_bundled_brain(p_limit integer)
        RETURNS TABLE(tenant_id uuid)
        LANGUAGE sql
        STABLE
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT o.id FROM organizations o
            WHERE o.status = 'active'
              AND o.ai_bundled_brain_provisioned_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM ai_provider_configs c WHERE c.tenant_id = o.id)
            ORDER BY o.created_at, o.id
            LIMIT least(greatest(p_limit, 1), 5000)
        $$
        """
    )
    op.execute("REVOKE ALL ON FUNCTION orgs_awaiting_bundled_brain(integer) FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION orgs_awaiting_bundled_brain(integer) TO aura_runtime")


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS orgs_awaiting_bundled_brain(integer)")
    op.drop_column("organizations", "ai_bundled_brain_provisioned_at")
