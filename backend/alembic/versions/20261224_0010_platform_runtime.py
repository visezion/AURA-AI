"""Platform runtime: durable jobs, emergency stops, stored objects and feature flags."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261224_0010"
down_revision: str | None = "20261223_0006"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
ZERO = "'00000000-0000-0000-0000-000000000000'::uuid"


def _force_rls(table: str) -> None:
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')


def _tenant_policy(table: str) -> None:
    _force_rls(table)
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )


def _platform_or_tenant_policies(table: str) -> None:
    """Platform rows (tenant_id IS NULL) are readable by the runtime but never writable by it."""
    _force_rls(table)
    own = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(
        f'CREATE POLICY "{table}_read" ON "{table}" FOR SELECT TO aura_runtime '
        f"USING (tenant_id IS NULL OR {own})"
    )
    for command, clause in (
        ("INSERT", f"WITH CHECK ({own})"),
        ("UPDATE", f"USING ({own}) WITH CHECK ({own})"),
        ("DELETE", f"USING ({own})"),
    ):
        op.execute(
            f'CREATE POLICY "{table}_tenant_{command.lower()}" ON "{table}" '
            f"FOR {command} TO aura_runtime {clause}"
        )
    # The migration/owner role administers platform-wide rows.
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
        "jobs",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("type", sa.String(120), nullable=False),
        sa.Column("payload_version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("payload", postgresql.JSONB(), nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column("status", sa.String(20), server_default="queued", nullable=False),
        sa.Column("attempts", sa.Integer(), server_default="0", nullable=False),
        sa.Column("max_attempts", sa.Integer(), server_default="5", nullable=False),
        sa.Column(
            "next_run_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("cancel_requested", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column("last_error_code", sa.String(80)),
        sa.Column("started_at", sa.DateTime(timezone=True)),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
        *_timestamps(),
        sa.CheckConstraint(
            "status IN ('queued', 'running', 'succeeded', 'failed', 'dead_lettered', 'cancelled')",
            name="ck_jobs_status_valid",
        ),
        sa.CheckConstraint("attempts >= 0 AND max_attempts > 0", name="ck_jobs_attempts_valid"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_jobs_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_jobs"),
        sa.UniqueConstraint("tenant_id", "idempotency_key", name="uq_jobs_tenant_idempotency"),
    )
    op.create_index("ix_jobs_status_next_run", "jobs", ["status", "next_run_at"])
    op.create_index(
        "ix_jobs_tenant_workspace_status", "jobs", ["tenant_id", "workspace_id", "status"]
    )

    op.create_table(
        "emergency_stops",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid()),
        sa.Column("capability", sa.String(20), nullable=False),
        sa.Column("reason", sa.String(500), nullable=False),
        sa.Column("active", sa.Boolean(), server_default=sa.true(), nullable=False),
        sa.Column("engaged_by", sa.Uuid()),
        sa.Column("released_by", sa.Uuid()),
        sa.Column("released_at", sa.DateTime(timezone=True)),
        *_timestamps(),
        sa.CheckConstraint(
            "capability IN ('all', 'publishing', 'ai', 'jobs')",
            name="ck_emergency_stops_capability_valid",
        ),
        sa.ForeignKeyConstraint(["tenant_id"], ["organizations.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["engaged_by"], ["platform_users.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["released_by"], ["platform_users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id", name="pk_emergency_stops"),
    )
    op.execute(
        f"CREATE UNIQUE INDEX uq_emergency_stops_active_scope ON emergency_stops "
        f"(coalesce(tenant_id, {ZERO}), capability) WHERE active"
    )

    op.create_table(
        "feature_flags",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid()),
        sa.Column("key", sa.String(80), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("updated_by", sa.Uuid()),
        *_timestamps(),
        sa.ForeignKeyConstraint(["tenant_id"], ["organizations.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["updated_by"], ["platform_users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id", name="pk_feature_flags"),
    )
    op.execute(
        f"CREATE UNIQUE INDEX uq_feature_flags_scope_key ON feature_flags "
        f"(coalesce(tenant_id, {ZERO}), key)"
    )

    op.create_table(
        "stored_objects",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("object_key", sa.String(300), nullable=False),
        sa.Column("display_name", sa.String(200)),
        sa.Column("content_type", sa.String(120), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("sha256", sa.String(64)),
        sa.Column("scan_status", sa.String(10), server_default="pending", nullable=False),
        sa.Column("scan_signature", sa.String(120)),
        sa.Column("uploaded_at", sa.DateTime(timezone=True)),
        sa.Column("scanned_at", sa.DateTime(timezone=True)),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column("created_by", sa.Uuid(), nullable=False),
        *_timestamps(),
        sa.CheckConstraint(
            "scan_status IN ('pending', 'clean', 'infected', 'error')",
            name="ck_stored_objects_scan_status_valid",
        ),
        sa.CheckConstraint("size_bytes > 0", name="ck_stored_objects_positive_size"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_stored_objects_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(["created_by"], ["platform_users.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id", name="pk_stored_objects"),
        sa.UniqueConstraint("tenant_id", "object_key", name="uq_stored_objects_tenant_key"),
        sa.UniqueConstraint("tenant_id", "idempotency_key", name="uq_stored_objects_tenant_idem"),
    )
    op.create_index(
        "ix_stored_objects_tenant_workspace",
        "stored_objects",
        ["tenant_id", "workspace_id", "scan_status"],
    )

    op.execute("GRANT SELECT, INSERT, UPDATE ON jobs TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE ON emergency_stops TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE ON feature_flags TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON stored_objects TO aura_runtime")
    _tenant_policy("jobs")
    _tenant_policy("stored_objects")
    _platform_or_tenant_policies("emergency_stops")
    _platform_or_tenant_policies("feature_flags")
    # Owner-role access to jobs lets the SECURITY DEFINER sweeper work even when the owner is
    # not a superuser (FORCE RLS applies to table owners).
    op.execute(
        'CREATE POLICY "jobs_owner_sweeper" ON "jobs" FOR ALL TO CURRENT_USER '
        "USING (true) WITH CHECK (true)"
    )

    # Cross-tenant recovery for the outbox sweeper. Returns identifiers only; the worker still
    # re-reads each job under its own tenant context.
    op.execute(
        """
        CREATE FUNCTION sweep_stale_jobs(
            p_queued_after_seconds integer, p_running_after_seconds integer, p_limit integer
        )
        RETURNS TABLE(job_id uuid, tenant_id uuid, workspace_id uuid)
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
        #variable_conflict use_column
        BEGIN
            UPDATE jobs SET status = 'dead_lettered', last_error_code = 'worker_lost',
                finished_at = now(), updated_at = now()
            WHERE status = 'running' AND attempts >= max_attempts
              AND updated_at < now() - make_interval(secs => p_running_after_seconds);
            UPDATE jobs SET status = 'queued', next_run_at = now(), updated_at = now(),
                last_error_code = 'worker_lost'
            WHERE status = 'running' AND attempts < max_attempts
              AND updated_at < now() - make_interval(secs => p_running_after_seconds);
            RETURN QUERY
            WITH picked AS (
                SELECT j.id FROM jobs j
                WHERE j.status = 'queued' AND j.next_run_at <= now()
                  AND j.updated_at < now() - make_interval(secs => p_queued_after_seconds)
                ORDER BY j.next_run_at LIMIT least(greatest(p_limit, 1), 1000)
                FOR UPDATE SKIP LOCKED
            )
            UPDATE jobs u SET updated_at = now() FROM picked WHERE u.id = picked.id
            RETURNING u.id, u.tenant_id, u.workspace_id;
        END
        $$
        """
    )
    op.execute("REVOKE ALL ON FUNCTION sweep_stale_jobs(integer, integer, integer) FROM PUBLIC")
    op.execute(
        "GRANT EXECUTE ON FUNCTION sweep_stale_jobs(integer, integer, integer) TO aura_runtime"
    )


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS sweep_stale_jobs(integer, integer, integer)")
    for table in ("stored_objects", "feature_flags", "emergency_stops", "jobs"):
        op.drop_table(table)
