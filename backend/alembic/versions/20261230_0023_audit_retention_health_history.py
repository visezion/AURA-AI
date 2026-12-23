"""Audit retention policy and AI provider health history.

* ``audit_retention_policies`` holds one optional row per tenant (no row = keep forever).
  ``aura_runtime`` can never DELETE from ``audit_events``: expired rows are removed only by the
  narrow SECURITY DEFINER function ``purge_expired_audit_events``, which deletes nothing newer
  than the tenant's configured retention, never deletes retention evidence
  (``audit.retention_*``) and writes an ``audit.retention_purged`` summary event atomically.
* ``ai_provider_health_checks`` is a per-provider health history (manual and scheduled probes),
  pruned on insert by the application.
* ``due_provider_health_probes`` is an identifiers-only discovery function for the beat probe.
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "20261230_0023"
down_revision: str | None = "20261230_0022"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"


def _rls(table: str) -> None:
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )


def upgrade() -> None:
    op.create_table(
        "audit_retention_policies",
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("retention_days", sa.Integer()),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column("updated_by_user_id", sa.Uuid(), nullable=False),
        sa.Column("last_purged_at", sa.DateTime(timezone=True)),
        sa.Column("last_purged_count", sa.Integer()),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "retention_days IS NULL OR retention_days BETWEEN 90 AND 3650",
            name="ck_audit_retention_days_range",
        ),
        sa.CheckConstraint("version > 0", name="ck_audit_retention_positive_version"),
        sa.ForeignKeyConstraint(
            ["tenant_id"],
            ["organizations.id"],
            name="fk_audit_retention_tenant",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(["updated_by_user_id"], ["platform_users.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("tenant_id", name="pk_audit_retention_policies"),
    )
    op.create_table(
        "ai_provider_health_checks",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("provider_id", sa.Uuid(), nullable=False),
        sa.Column("healthy", sa.Boolean(), nullable=False),
        sa.Column("latency_ms", sa.Integer(), nullable=False),
        sa.Column("detail", sa.String(200), nullable=False, server_default=""),
        sa.Column("source", sa.String(10), nullable=False),
        sa.Column(
            "checked_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint("source IN ('manual', 'scheduled')", name="ck_provider_health_source"),
        sa.CheckConstraint("latency_ms >= 0", name="ck_provider_health_latency"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "provider_id"],
            ["ai_provider_configs.tenant_id", "ai_provider_configs.id"],
            name="fk_provider_health_provider",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_ai_provider_health_checks"),
    )
    op.create_index(
        "ix_provider_health_provider_checked",
        "ai_provider_health_checks",
        ["tenant_id", "provider_id", "checked_at"],
    )
    op.execute("GRANT SELECT, INSERT, UPDATE ON audit_retention_policies TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, DELETE ON ai_provider_health_checks TO aura_runtime")
    _rls("audit_retention_policies")
    _rls("ai_provider_health_checks")
    # Owner-role policies let the SECURITY DEFINER functions work when the owner is not a
    # superuser (FORCE RLS applies to table owners). They are not reachable by aura_runtime.
    op.execute(
        'CREATE POLICY "audit_retention_owner" ON "audit_retention_policies" '
        "FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true)"
    )
    op.execute(
        'CREATE POLICY "audit_events_owner_retention" ON "audit_events" '
        "FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true)"
    )
    op.execute(
        'CREATE POLICY "ai_provider_configs_owner_probe" ON "ai_provider_configs" '
        "FOR SELECT TO CURRENT_USER USING (true)"
    )

    op.execute(
        r"""
        CREATE FUNCTION purge_expired_audit_events(p_batch integer)
        RETURNS TABLE(out_tenant_id uuid, out_deleted integer)
        LANGUAGE plpgsql
        VOLATILE
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
        DECLARE
            pol record;
            n integer;
            ws uuid;
            batch integer := least(greatest(p_batch, 1), 10000);
        BEGIN
            FOR pol IN
                SELECT p.tenant_id AS tid, p.retention_days AS days, p.updated_by_user_id AS actor
                FROM audit_retention_policies p
                WHERE p.retention_days IS NOT NULL
                ORDER BY coalesce(p.last_purged_at, 'epoch'::timestamptz), p.tenant_id
            LOOP
                WITH doomed AS (
                    SELECT e.id FROM audit_events e
                    WHERE e.tenant_id = pol.tid
                      AND e.created_at < now() - make_interval(days => pol.days)
                      AND e.action NOT LIKE 'audit.retention\_%'
                    ORDER BY e.created_at, e.id
                    LIMIT batch
                    FOR UPDATE SKIP LOCKED
                ), gone AS (
                    DELETE FROM audit_events e USING doomed d WHERE e.id = d.id
                    RETURNING e.workspace_id
                )
                SELECT count(*)::integer, min(g.workspace_id::text)::uuid INTO n, ws FROM gone g;
                IF n > 0 THEN
                    INSERT INTO audit_events (id, tenant_id, workspace_id, actor_user_id, action,
                        resource_type, resource_id, idempotency_key)
                    VALUES (gen_random_uuid(), pol.tid, ws, pol.actor, 'audit.retention_purged',
                        'audit_retention', pol.tid,
                        'retention-purge:' || gen_random_uuid()::text);
                    UPDATE audit_retention_policies SET last_purged_at = now(),
                        last_purged_count = n WHERE tenant_id = pol.tid;
                    out_tenant_id := pol.tid;
                    out_deleted := n;
                    RETURN NEXT;
                END IF;
            END LOOP;
        END
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION due_provider_health_probes(p_interval_seconds integer, p_limit integer)
        RETURNS TABLE(tenant_id uuid, provider_id uuid)
        LANGUAGE sql
        STABLE
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
            SELECT c.tenant_id, c.id FROM ai_provider_configs c
            WHERE c.enabled
              AND (c.last_health_at IS NULL
                   OR c.last_health_at < now() - make_interval(secs => p_interval_seconds))
            ORDER BY c.last_health_at NULLS FIRST, c.id
            LIMIT least(greatest(p_limit, 1), 1000)
        $$
        """
    )
    for signature in (
        "purge_expired_audit_events(integer)",
        "due_provider_health_probes(integer, integer)",
    ):
        op.execute(f"REVOKE ALL ON FUNCTION {signature} FROM PUBLIC")
        op.execute(f"GRANT EXECUTE ON FUNCTION {signature} TO aura_runtime")


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS due_provider_health_probes(integer, integer)")
    op.execute("DROP FUNCTION IF EXISTS purge_expired_audit_events(integer)")
    op.execute('DROP POLICY IF EXISTS "ai_provider_configs_owner_probe" ON "ai_provider_configs"')
    op.execute('DROP POLICY IF EXISTS "audit_events_owner_retention" ON "audit_events"')
    op.drop_index("ix_provider_health_provider_checked", table_name="ai_provider_health_checks")
    op.drop_table("ai_provider_health_checks")
    op.drop_table("audit_retention_policies")
