"""Privacy-friendly first-party analytics: sites, raw events, tracked links, rollups."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261226_0017"
down_revision: str | None = "20261225_0013"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
WORKSPACE_FK = ["tenant_id", "workspace_id"]
WORKSPACE_REF = ["workspaces.tenant_id", "workspaces.id"]
EVENTS_KEY = "analytics.events.monthly"
ZERO_UUID = "00000000-0000-0000-0000-000000000000"


def _policies(table: str, *, owner_access: bool = False) -> None:
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )
    if owner_access:
        # Read path for the narrow SECURITY DEFINER lookups used by public, unauthenticated
        # endpoints (site key / link slug resolution). The runtime role stays tenant-bound.
        op.execute(
            f'CREATE POLICY "{table}_owner_admin" ON "{table}" FOR ALL TO CURRENT_USER '
            "USING (true) WITH CHECK (true)"
        )


def _timestamps() -> list[sa.Column]:
    return [
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    ]


def _scope() -> list[sa.Column]:
    return [
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
    ]


def _workspace_fk(table: str) -> sa.ForeignKeyConstraint:
    return sa.ForeignKeyConstraint(
        WORKSPACE_FK, WORKSPACE_REF, name=f"fk_{table}_tenant_workspace", ondelete="CASCADE"
    )


def upgrade() -> None:
    op.create_table(
        "analytics_sites",
        sa.Column("id", sa.Uuid(), nullable=False),
        *_scope(),
        sa.Column("product_id", sa.Uuid()),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("site_key", sa.String(40), nullable=False),
        sa.Column("domains", postgresql.JSONB(), nullable=False),
        sa.Column("props_allowlist", postgresql.JSONB(), server_default="[]", nullable=False),
        sa.Column("status", sa.String(10), server_default="active", nullable=False),
        sa.Column("retention_days", sa.Integer(), server_default="90", nullable=False),
        sa.Column("rolled_up_through", sa.DateTime(timezone=True)),
        sa.Column("metered_through", sa.DateTime(timezone=True)),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column("last_mutation_key", sa.String(160)),
        sa.Column("created_by", sa.Uuid(), nullable=False),
        *_timestamps(),
        sa.CheckConstraint("status IN ('active', 'paused')", name="ck_analytics_sites_status"),
        sa.CheckConstraint(
            "retention_days BETWEEN 7 AND 730", name="ck_analytics_sites_retention_days"
        ),
        _workspace_fk("analytics_sites"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id", "product_id"],
            ["products.tenant_id", "products.workspace_id", "products.id"],
            name="fk_analytics_sites_product",
            ondelete="SET NULL (product_id)",
        ),
        sa.ForeignKeyConstraint(["created_by"], ["platform_users.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id", name="pk_analytics_sites"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_analytics_sites_tenant_id"),
        sa.UniqueConstraint("site_key", name="uq_analytics_sites_site_key"),
        sa.UniqueConstraint(
            "tenant_id", "idempotency_key", name="uq_analytics_sites_tenant_idempotency"
        ),
    )
    op.create_index("ix_analytics_sites_workspace", "analytics_sites", WORKSPACE_FK)

    # Raw events. The primary key includes occurred_at so the table can be range-partitioned by
    # occurred_at later without a key change. Only a path, a referrer host and a daily-rotating
    # salted visitor hash are stored: no IP address, no user agent, no query string.
    op.create_table(
        "analytics_events",
        sa.Column("id", sa.Uuid(), server_default=sa.text("gen_random_uuid()"), nullable=False),
        *_scope(),
        sa.Column("site_id", sa.Uuid(), nullable=False),
        sa.Column(
            "occurred_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("event_type", sa.String(10), nullable=False),
        sa.Column("name", sa.String(64)),
        sa.Column("path", sa.String(300), nullable=False),
        sa.Column("referrer_host", sa.String(255)),
        sa.Column("utm_source", sa.String(120)),
        sa.Column("utm_medium", sa.String(120)),
        sa.Column("utm_campaign", sa.String(120)),
        sa.Column("utm_content", sa.String(120)),
        sa.Column("utm_term", sa.String(120)),
        sa.Column("utm_id", sa.String(120)),
        sa.Column("props", postgresql.JSONB()),
        sa.Column("visitor_hash", sa.String(32), nullable=False),
        sa.CheckConstraint("event_type IN ('pageview', 'event')", name="ck_analytics_events_type"),
        _workspace_fk("analytics_events"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "site_id"],
            ["analytics_sites.tenant_id", "analytics_sites.id"],
            name="fk_analytics_events_tenant_site",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", "occurred_at", name="pk_analytics_events"),
    )
    op.create_index("ix_analytics_events_site_time", "analytics_events", ["site_id", "occurred_at"])

    op.create_table(
        "tracked_links",
        sa.Column("id", sa.Uuid(), nullable=False),
        *_scope(),
        sa.Column("product_id", sa.Uuid()),
        # Owned by the campaign, publishing and content modules: intentionally no foreign keys,
        # the API stores them as opaque attribution references.
        sa.Column("campaign_id", sa.Uuid()),
        sa.Column("publication_id", sa.Uuid()),
        sa.Column("content_id", sa.Uuid()),
        sa.Column("slug", sa.String(16), nullable=False),
        sa.Column("label", sa.String(200)),
        sa.Column("destination_url", sa.String(2000), nullable=False),
        sa.Column("utm_source", sa.String(120)),
        sa.Column("utm_medium", sa.String(120)),
        sa.Column("utm_campaign", sa.String(120)),
        sa.Column("utm_content", sa.String(120)),
        sa.Column("utm_term", sa.String(120)),
        sa.Column("status", sa.String(10), server_default="active", nullable=False),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column("last_mutation_key", sa.String(160)),
        sa.Column("created_by", sa.Uuid(), nullable=False),
        *_timestamps(),
        sa.CheckConstraint("status IN ('active', 'archived')", name="ck_tracked_links_status"),
        sa.CheckConstraint(
            "destination_url ~* '^https?://'", name="ck_tracked_links_destination_scheme"
        ),
        _workspace_fk("tracked_links"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id", "product_id"],
            ["products.tenant_id", "products.workspace_id", "products.id"],
            name="fk_tracked_links_product",
            ondelete="SET NULL (product_id)",
        ),
        sa.ForeignKeyConstraint(["created_by"], ["platform_users.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id", name="pk_tracked_links"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_tracked_links_tenant_id"),
        sa.UniqueConstraint("slug", name="uq_tracked_links_slug"),
        sa.UniqueConstraint(
            "tenant_id", "idempotency_key", name="uq_tracked_links_tenant_idempotency"
        ),
    )
    op.create_index("ix_tracked_links_workspace", "tracked_links", WORKSPACE_FK)
    op.create_index(
        "ix_tracked_links_publication",
        "tracked_links",
        ["tenant_id", "publication_id"],
        postgresql_where=sa.text("publication_id IS NOT NULL"),
    )

    op.create_table(
        "tracked_link_clicks",
        sa.Column("id", sa.Uuid(), server_default=sa.text("gen_random_uuid()"), nullable=False),
        *_scope(),
        sa.Column("link_id", sa.Uuid(), nullable=False),
        sa.Column(
            "clicked_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("visitor_hash", sa.String(32)),
        sa.Column("referrer_host", sa.String(255)),
        _workspace_fk("tracked_link_clicks"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "link_id"],
            ["tracked_links.tenant_id", "tracked_links.id"],
            name="fk_tracked_link_clicks_tenant_link",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", "clicked_at", name="pk_tracked_link_clicks"),
    )
    op.create_index(
        "ix_tracked_link_clicks_link_time", "tracked_link_clicks", ["link_id", "clicked_at"]
    )

    op.create_table(
        "analytics_daily",
        sa.Column("id", sa.Uuid(), server_default=sa.text("gen_random_uuid()"), nullable=False),
        *_scope(),
        sa.Column("site_id", sa.Uuid(), nullable=False),
        sa.Column("day", sa.Date(), nullable=False),
        sa.Column("pageviews", sa.Integer(), server_default="0", nullable=False),
        sa.Column("visitors", sa.Integer(), server_default="0", nullable=False),
        sa.Column("events", sa.Integer(), server_default="0", nullable=False),
        sa.Column("dropped_events", sa.Integer(), server_default="0", nullable=False),
        sa.Column("top_pages", postgresql.JSONB(), server_default="[]", nullable=False),
        sa.Column("top_referrers", postgresql.JSONB(), server_default="[]", nullable=False),
        sa.Column("utm_sources", postgresql.JSONB(), server_default="[]", nullable=False),
        sa.Column("utm_campaigns", postgresql.JSONB(), server_default="[]", nullable=False),
        *_timestamps(),
        _workspace_fk("analytics_daily"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "site_id"],
            ["analytics_sites.tenant_id", "analytics_sites.id"],
            name="fk_analytics_daily_tenant_site",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_analytics_daily"),
        sa.UniqueConstraint("site_id", "day", name="uq_analytics_daily_site_day"),
    )

    op.create_table(
        "analytics_attribution_daily",
        sa.Column("id", sa.Uuid(), server_default=sa.text("gen_random_uuid()"), nullable=False),
        *_scope(),
        sa.Column("day", sa.Date(), nullable=False),
        sa.Column("kind", sa.String(10), nullable=False),
        sa.Column("key", sa.String(200), nullable=False),
        sa.Column("link_id", sa.Uuid()),
        sa.Column("product_id", sa.Uuid()),
        sa.Column("clicks", sa.Integer(), server_default="0", nullable=False),
        sa.Column("visits", sa.Integer(), server_default="0", nullable=False),
        *_timestamps(),
        sa.CheckConstraint(
            "kind IN ('campaign', 'source', 'link')", name="ck_analytics_attribution_kind"
        ),
        _workspace_fk("analytics_attribution_daily"),
        sa.PrimaryKeyConstraint("id", name="pk_analytics_attribution_daily"),
    )
    op.execute(
        "CREATE UNIQUE INDEX uq_analytics_attribution_daily_key ON analytics_attribution_daily "
        f"(tenant_id, workspace_id, day, kind, key, COALESCE(product_id, '{ZERO_UUID}'::uuid))"
    )
    op.create_index(
        "ix_analytics_attribution_daily_day",
        "analytics_attribution_daily",
        ["tenant_id", "workspace_id", "kind", "day"],
    )

    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON analytics_sites TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, DELETE ON analytics_events TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON tracked_links TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, DELETE ON tracked_link_clicks TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON analytics_daily TO aura_runtime")
    op.execute(
        "GRANT SELECT, INSERT, UPDATE, DELETE ON analytics_attribution_daily TO aura_runtime"
    )
    _policies("analytics_sites", owner_access=True)
    _policies("tracked_links", owner_access=True)
    for table in (
        "analytics_events",
        "tracked_link_clicks",
        "analytics_daily",
        "analytics_attribution_daily",
    ):
        _policies(table)

    op.execute(
        """
        CREATE FUNCTION analytics_resolve_site(p_site_key text)
        RETURNS TABLE(site_id uuid, tenant_id uuid, workspace_id uuid, status text,
                      domains jsonb, props_allowlist jsonb)
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT id, tenant_id, workspace_id, status::text, domains, props_allowlist
            FROM analytics_sites WHERE site_key = p_site_key
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION analytics_resolve_link(p_slug text)
        RETURNS TABLE(link_id uuid, tenant_id uuid, workspace_id uuid, destination_url text,
                      utm_source text, utm_medium text, utm_campaign text, utm_content text,
                      utm_term text, status text)
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT id, tenant_id, workspace_id, destination_url::text, utm_source::text,
                   utm_medium::text, utm_campaign::text, utm_content::text, utm_term::text,
                   status::text
            FROM tracked_links WHERE slug = p_slug
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION due_analytics_workspaces(p_limit integer)
        RETURNS TABLE(tenant_id uuid, workspace_id uuid)
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT DISTINCT u.tenant_id, u.workspace_id FROM (
                SELECT s.tenant_id, s.workspace_id FROM analytics_sites s
                UNION ALL
                SELECT l.tenant_id, l.workspace_id FROM tracked_links l
            ) u LIMIT least(greatest(p_limit, 1), 5000)
        $$
        """
    )
    for signature in (
        "analytics_resolve_site(text)",
        "analytics_resolve_link(text)",
        "due_analytics_workspaces(integer)",
    ):
        op.execute(f"REVOKE ALL ON FUNCTION {signature} FROM PUBLIC")
        op.execute(f"GRANT EXECUTE ON FUNCTION {signature} TO aura_runtime")

    # Metering entitlement; community plan versions get the documented default allowance.
    op.execute(
        "INSERT INTO entitlement_definitions (key, unit, description) VALUES "
        f"('{EVENTS_KEY}', 'event', 'Analytics events collected per billing period') "
        "ON CONFLICT (key) DO NOTHING"
    )
    op.execute(
        "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, enabled, limit_mode, "
        f"limit_value) SELECT pv.id, '{EVENTS_KEY}', true, 'finite', 100000 FROM plan_versions pv "
        "JOIN plans p ON p.id = pv.plan_id WHERE p.code = 'community' "
        "ON CONFLICT (plan_version_id, entitlement_key) DO NOTHING"
    )


def downgrade() -> None:
    for signature in (
        "due_analytics_workspaces(integer)",
        "analytics_resolve_link(text)",
        "analytics_resolve_site(text)",
    ):
        op.execute(f"DROP FUNCTION IF EXISTS {signature}")
    for table in (
        "analytics_attribution_daily",
        "analytics_daily",
        "tracked_link_clicks",
        "tracked_links",
        "analytics_events",
        "analytics_sites",
    ):
        op.drop_table(table)
    # Entitlement rows are retained: usage_events history may reference the definition.
