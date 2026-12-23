"""Encrypted secret store, channel connections, publications and metric observations."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261225_0013"
down_revision: str | None = "20261225_0012"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
WORKSPACE_FK = ["tenant_id", "workspace_id"]
WORKSPACE_REF = ["workspaces.tenant_id", "workspaces.id"]


def _tenant_policy(table: str, *, owner_access: bool = False) -> None:
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )
    if owner_access:
        # Explicit cross-tenant access for the owner/migration role only (rotation CLI and the
        # SECURITY DEFINER metrics sweeper). The runtime role stays tenant-bound.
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


def upgrade() -> None:
    op.create_table(
        "encrypted_secrets",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("purpose", sa.String(80), nullable=False),
        sa.Column("key_id", sa.String(80), nullable=False),
        sa.Column("nonce", sa.LargeBinary(), nullable=False),
        sa.Column("ciphertext", sa.LargeBinary(), nullable=False),
        sa.Column("wrapped_dek", sa.LargeBinary(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("rotated_at", sa.DateTime(timezone=True)),
        sa.ForeignKeyConstraint(
            WORKSPACE_FK,
            WORKSPACE_REF,
            name="fk_encrypted_secrets_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_encrypted_secrets"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_encrypted_secrets_tenant_id"),
    )
    op.create_index("ix_encrypted_secrets_key_id", "encrypted_secrets", ["key_id"])

    op.create_table(
        "channel_connections",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("provider", sa.String(20), nullable=False),
        sa.Column("display_name", sa.String(200), nullable=False),
        sa.Column("account_handle", sa.String(300), nullable=False),
        sa.Column("account_id", sa.String(300), nullable=False),
        sa.Column("instance_url", sa.String(300), nullable=False),
        sa.Column("secret_id", sa.Uuid()),
        sa.Column("status", sa.String(20), server_default="active", nullable=False),
        sa.Column("scopes", sa.String(300), server_default="", nullable=False),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column("created_by", sa.Uuid(), nullable=False),
        *_timestamps(),
        sa.CheckConstraint(
            "provider IN ('mastodon', 'bluesky')", name="ck_channel_connections_provider"
        ),
        sa.CheckConstraint(
            "status IN ('active', 'needs_reauth', 'disabled')", name="ck_channel_connections_status"
        ),
        sa.ForeignKeyConstraint(
            WORKSPACE_FK,
            WORKSPACE_REF,
            name="fk_channel_connections_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "secret_id"],
            ["encrypted_secrets.tenant_id", "encrypted_secrets.id"],
            name="fk_channel_connections_tenant_secret",
            ondelete="SET NULL (secret_id)",
        ),
        sa.ForeignKeyConstraint(["created_by"], ["platform_users.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id", name="pk_channel_connections"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_channel_connections_tenant_id"),
        sa.UniqueConstraint(
            "tenant_id",
            "workspace_id",
            "provider",
            "account_id",
            name="uq_channel_connections_account",
        ),
    )
    op.create_index(
        "ix_channel_connections_workspace", "channel_connections", ["tenant_id", "workspace_id"]
    )

    op.create_table(
        "mastodon_apps",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("instance_host", sa.String(255), nullable=False),
        sa.Column("redirect_uri", sa.String(500), nullable=False),
        sa.Column("client_id", sa.String(300), nullable=False),
        sa.Column("secret_id", sa.Uuid(), nullable=False),
        sa.Column("scopes", sa.String(300), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.ForeignKeyConstraint(
            WORKSPACE_FK,
            WORKSPACE_REF,
            name="fk_mastodon_apps_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "secret_id"],
            ["encrypted_secrets.tenant_id", "encrypted_secrets.id"],
            name="fk_mastodon_apps_tenant_secret",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_mastodon_apps"),
        sa.UniqueConstraint(
            "tenant_id",
            "workspace_id",
            "instance_host",
            "redirect_uri",
            name="uq_mastodon_apps_instance",
        ),
    )

    op.create_table(
        "publications",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        # Content tables are owned by the content module; ids are validated through its API.
        sa.Column("content_asset_id", sa.Uuid(), nullable=False),
        sa.Column("content_version_id", sa.Uuid(), nullable=False),
        sa.Column("channel_connection_id", sa.Uuid(), nullable=False),
        sa.Column(
            "scheduled_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("status", sa.String(20), server_default="scheduled", nullable=False),
        sa.Column("attempts", sa.Integer(), server_default="0", nullable=False),
        sa.Column("schedule_seq", sa.Integer(), server_default="0", nullable=False),
        sa.Column("external_id", sa.String(300)),
        sa.Column("external_url", sa.String(1000)),
        sa.Column("receipts", postgresql.JSONB(), server_default="[]", nullable=False),
        sa.Column("error_code", sa.String(80)),
        sa.Column("published_at", sa.DateTime(timezone=True)),
        sa.Column("quota_reservation_id", sa.Uuid()),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column("created_by", sa.Uuid(), nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        *_timestamps(),
        sa.CheckConstraint(
            "status IN ('scheduled', 'publishing', 'published', 'failed', 'cancelled', 'blocked')",
            name="ck_publications_status",
        ),
        sa.CheckConstraint("attempts >= 0", name="ck_publications_attempts"),
        sa.ForeignKeyConstraint(
            WORKSPACE_FK,
            WORKSPACE_REF,
            name="fk_publications_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "channel_connection_id"],
            ["channel_connections.tenant_id", "channel_connections.id"],
            name="fk_publications_tenant_connection",
            ondelete="RESTRICT",
        ),
        sa.ForeignKeyConstraint(["created_by"], ["platform_users.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id", name="pk_publications"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_publications_tenant_id"),
        sa.UniqueConstraint(
            "channel_connection_id", "content_version_id", name="uq_publications_connection_version"
        ),
    )
    op.create_index(
        "ix_publications_workspace_schedule",
        "publications",
        ["tenant_id", "workspace_id", "scheduled_at"],
    )
    op.create_index("ix_publications_published", "publications", ["status", "published_at"])

    op.create_table(
        "metric_observations",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("publication_id", sa.Uuid(), nullable=False),
        sa.Column("source", sa.String(20), nullable=False),
        sa.Column(
            "collected_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("metrics", postgresql.JSONB(), nullable=False),
        sa.Column("provenance", postgresql.JSONB(), nullable=False),
        sa.ForeignKeyConstraint(
            WORKSPACE_FK,
            WORKSPACE_REF,
            name="fk_metric_observations_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "publication_id"],
            ["publications.tenant_id", "publications.id"],
            name="fk_metric_observations_tenant_publication",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_metric_observations"),
    )
    op.create_index(
        "ix_metric_observations_publication",
        "metric_observations",
        ["publication_id", "collected_at"],
    )

    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON encrypted_secrets TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE ON channel_connections TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON mastodon_apps TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE ON publications TO aura_runtime")
    op.execute("GRANT SELECT, INSERT ON metric_observations TO aura_runtime")
    _tenant_policy("encrypted_secrets", owner_access=True)
    _tenant_policy("channel_connections")
    _tenant_policy("mastodon_apps")
    _tenant_policy("publications", owner_access=True)
    _tenant_policy("metric_observations", owner_access=True)

    # Cross-tenant discovery for the hourly metrics sweeper; returns identifiers only.
    op.execute(
        """
        CREATE FUNCTION due_metric_collections(
            p_window_days integer, p_min_age_seconds integer, p_limit integer
        )
        RETURNS TABLE(publication_id uuid, tenant_id uuid, workspace_id uuid)
        LANGUAGE sql
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT p.id, p.tenant_id, p.workspace_id FROM publications p
            WHERE p.status = 'published'
              AND p.published_at > now() - make_interval(days => p_window_days)
              AND NOT EXISTS (
                  SELECT 1 FROM metric_observations m
                  WHERE m.publication_id = p.id AND m.tenant_id = p.tenant_id
                    AND m.collected_at > now() - make_interval(secs => p_min_age_seconds)
              )
            ORDER BY p.published_at LIMIT least(greatest(p_limit, 1), 1000)
        $$
        """
    )
    op.execute(
        "REVOKE ALL ON FUNCTION due_metric_collections(integer, integer, integer) FROM PUBLIC"
    )
    op.execute(
        "GRANT EXECUTE ON FUNCTION due_metric_collections(integer, integer, integer) "
        "TO aura_runtime"
    )


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS due_metric_collections(integer, integer, integer)")
    for table in (
        "metric_observations",
        "publications",
        "mastodon_apps",
        "channel_connections",
        "encrypted_secrets",
    ):
        op.drop_table(table)
