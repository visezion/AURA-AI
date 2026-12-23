"""Platform-admin "AURA business" summary: metadata-only counts, no tenant content.

``admin_business_summary`` is a SECURITY DEFINER function that re-checks the caller's platform
role (readonly or above) and returns counts only: organizations, workspaces, members and
subscription states. It reads only tables that already carry an owner-read policy for the
platform administration functions (migration 20261226_0018). It records no audit event because it
returns no per-tenant data (the same as ``admin_system_stats``).
"""

from collections.abc import Sequence

from alembic import op

revision: str = "20261231_0027"
down_revision: str | None = "20261231_0025"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SIGNATURE = "admin_business_summary(uuid, timestamptz)"


def upgrade() -> None:
    op.execute(
        """
        CREATE FUNCTION admin_business_summary(p_admin uuid, p_since timestamptz)
        RETURNS TABLE(
            organizations_total bigint, organizations_active bigint,
            organizations_suspended bigint, organizations_created_in_period bigint,
            workspaces_total bigint, members_total bigint, members_joined_in_period bigint,
            subscriptions_trial bigint, subscriptions_active bigint, subscriptions_grace bigint,
            subscriptions_suspended bigint, subscriptions_expired bigint,
            subscriptions_with_provider bigint
        )
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp STABLE
        AS $$
        #variable_conflict use_column
        BEGIN
            PERFORM _admin_assert(p_admin, 'readonly');
            RETURN QUERY SELECT
                (SELECT count(*) FROM organizations),
                (SELECT count(*) FROM organizations o WHERE o.status::text = 'active'),
                (SELECT count(*) FROM organizations o WHERE o.status::text = 'suspended'),
                (SELECT count(*) FROM organizations o WHERE o.created_at >= p_since),
                (SELECT count(*) FROM workspaces),
                (SELECT count(DISTINCT m.user_id) FROM memberships m
                    WHERE m.status::text = 'active'),
                (SELECT count(DISTINCT m.user_id) FROM memberships m
                    WHERE m.status::text = 'active' AND m.created_at >= p_since),
                (SELECT count(*) FROM subscriptions s WHERE s.status::text = 'trial'),
                (SELECT count(*) FROM subscriptions s WHERE s.status::text = 'active'),
                (SELECT count(*) FROM subscriptions s WHERE s.status::text = 'grace'),
                (SELECT count(*) FROM subscriptions s WHERE s.status::text = 'suspended'),
                (SELECT count(*) FROM subscriptions s WHERE s.status::text = 'expired'),
                (SELECT count(DISTINCT c.tenant_id) FROM billing_customers c
                    WHERE c.provider_subscription_id IS NOT NULL);
        END
        $$
        """
    )
    op.execute(f"REVOKE ALL ON FUNCTION {SIGNATURE} FROM PUBLIC")
    op.execute(f"GRANT EXECUTE ON FUNCTION {SIGNATURE} TO aura_runtime")


def downgrade() -> None:
    op.execute(f"DROP FUNCTION IF EXISTS {SIGNATURE}")
