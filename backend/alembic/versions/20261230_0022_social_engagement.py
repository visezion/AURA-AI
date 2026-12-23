"""Social engagement inbox: ``social_engagements`` plus per-channel sync state.

* ``social_engagements`` is tenant-owned with forced RLS. Rows hold *untrusted* third-party text
  fetched through official provider APIs; it is only ever displayed, never executed or followed.
* ``channel_connections`` gains the per-channel sync cursor and health columns.
* ``publications.reply_to`` carries the provider reply reference of a reply publication. Replies
  still go through the content approval and publication pipeline.
* ``due_engagement_syncs`` is a narrow SECURITY DEFINER discovery function for the beat sweeper
  (identifiers only, per-tenant capped for fairness).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261230_0022"
down_revision: str | None = "20261229_0021"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
KINDS = "'mention', 'reply', 'quote', 'like', 'repost', 'follow'"


def upgrade() -> None:
    op.create_table(
        "social_engagements",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("channel_id", sa.Uuid(), nullable=False),
        sa.Column("publication_id", sa.Uuid()),
        sa.Column("provider", sa.String(20), nullable=False),
        sa.Column("external_id", sa.String(300), nullable=False),
        sa.Column("kind", sa.String(10), nullable=False),
        sa.Column("author_handle", sa.String(300), nullable=False),
        sa.Column("author_display_name", sa.String(200), nullable=False, server_default=""),
        sa.Column("author_url", sa.String(1000)),
        sa.Column("text", sa.String(2000), nullable=False, server_default=""),
        sa.Column("url", sa.String(1000)),
        sa.Column("created_at_remote", sa.DateTime(timezone=True), nullable=False),
        sa.Column(
            "fetched_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("status", sa.String(10), server_default="new", nullable=False),
        sa.Column("handled_by", sa.Uuid()),
        sa.Column("handled_at", sa.DateTime(timezone=True)),
        sa.Column("provider_ref", postgresql.JSONB(), server_default="{}", nullable=False),
        sa.Column("reply_content_id", sa.Uuid()),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(f"kind IN ({KINDS})", name="ck_social_engagements_kind"),
        sa.CheckConstraint(
            "status IN ('new', 'handled', 'archived')", name="ck_social_engagements_status"
        ),
        sa.CheckConstraint(
            "provider IN ('mastodon', 'bluesky')", name="ck_social_engagements_provider"
        ),
        sa.CheckConstraint("jsonb_typeof(provider_ref) = 'object'", name="ck_social_eng_ref"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_social_engagements_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "channel_id"],
            ["channel_connections.tenant_id", "channel_connections.id"],
            name="fk_social_engagements_tenant_channel",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "publication_id"],
            ["publications.tenant_id", "publications.id"],
            name="fk_social_engagements_tenant_publication",
            ondelete="SET NULL (publication_id)",
        ),
        sa.ForeignKeyConstraint(
            ["handled_by"],
            ["platform_users.id"],
            name="fk_social_engagements_handled_by",
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_social_engagements"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_social_engagements_tenant_id"),
        sa.UniqueConstraint("channel_id", "external_id", name="uq_social_engagements_external"),
    )
    op.create_index(
        "ix_social_engagements_inbox",
        "social_engagements",
        [
            "tenant_id",
            "workspace_id",
            "status",
            sa.text("created_at_remote DESC"),
            sa.text("id DESC"),
        ],
    )
    op.create_index(
        "ix_social_engagements_reply_content",
        "social_engagements",
        ["tenant_id", "channel_id", "reply_content_id"],
        postgresql_where=sa.text("reply_content_id IS NOT NULL"),
    )

    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute('ALTER TABLE "social_engagements" ENABLE ROW LEVEL SECURITY')
    op.execute('ALTER TABLE "social_engagements" FORCE ROW LEVEL SECURITY')
    op.execute(
        'CREATE POLICY "social_engagements_tenant_isolation" ON "social_engagements" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON social_engagements TO aura_runtime")

    # Per-channel sync state (cursor = provider-specific high-water mark, never a credential).
    op.add_column("channel_connections", sa.Column("engagement_cursor", sa.String(300)))
    op.add_column(
        "channel_connections", sa.Column("engagement_synced_at", sa.DateTime(timezone=True))
    )
    op.add_column(
        "channel_connections", sa.Column("engagement_next_at", sa.DateTime(timezone=True))
    )
    op.add_column("channel_connections", sa.Column("engagement_error", sa.String(80)))
    op.add_column("publications", sa.Column("reply_to", postgresql.JSONB()))
    op.create_check_constraint(
        "ck_publications_reply_to",
        "publications",
        "reply_to IS NULL OR jsonb_typeof(reply_to) = 'object'",
    )

    # The sweeper runs as the owner role through a definer function; the runtime role keeps
    # tenant-bound access only. SELECT only, so this policy cannot widen any write.
    op.execute(
        'CREATE POLICY "channel_connections_owner_lookup" ON "channel_connections" '
        "FOR SELECT TO CURRENT_USER USING (true)"
    )
    op.execute(
        """
        CREATE FUNCTION due_engagement_syncs(
            p_min_age_seconds integer, p_limit integer, p_per_tenant integer
        )
        RETURNS TABLE(channel_id uuid, tenant_id uuid, workspace_id uuid)
        LANGUAGE sql
        STABLE
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT s.id, s.tenant_id, s.workspace_id FROM (
                SELECT c.id, c.tenant_id, c.workspace_id,
                       coalesce(c.engagement_synced_at, 'epoch'::timestamptz) AS last_sync,
                       row_number() OVER (
                           PARTITION BY c.tenant_id
                           ORDER BY coalesce(c.engagement_synced_at, 'epoch'::timestamptz), c.id
                       ) AS rn
                FROM channel_connections c
                WHERE c.status = 'active' AND c.secret_id IS NOT NULL
                  AND coalesce(c.engagement_error, '') <> 'missing_scope'
                  AND (c.engagement_synced_at IS NULL
                       OR c.engagement_synced_at < now() - make_interval(secs => p_min_age_seconds))
                  AND (c.engagement_next_at IS NULL OR c.engagement_next_at <= now())
            ) s
            WHERE s.rn <= least(greatest(p_per_tenant, 1), 100)
            ORDER BY s.last_sync, s.id
            LIMIT least(greatest(p_limit, 1), 1000)
        $$
        """
    )
    op.execute("REVOKE ALL ON FUNCTION due_engagement_syncs(integer, integer, integer) FROM PUBLIC")
    op.execute(
        "GRANT EXECUTE ON FUNCTION due_engagement_syncs(integer, integer, integer) TO aura_runtime"
    )


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS due_engagement_syncs(integer, integer, integer)")
    op.execute('DROP POLICY IF EXISTS "channel_connections_owner_lookup" ON "channel_connections"')
    op.drop_constraint("ck_publications_reply_to", "publications", type_="check")
    op.drop_column("publications", "reply_to")
    for column in (
        "engagement_error",
        "engagement_next_at",
        "engagement_synced_at",
        "engagement_cursor",
    ):
        op.drop_column("channel_connections", column)
    op.drop_table("social_engagements")
