"""Job recovery: sweeper reports dead-lettered and requeued jobs so domain rows get settled.

``sweep_stale_jobs`` now returns identifiers plus the job type, payload (identifiers only),
attempts and an outcome (``queued`` | ``requeued`` | ``dead_lettered``). The worker settles the
domain rows of dead-lettered jobs under the job's own tenant context; the function itself never
writes domain tables. Requeued (worker-lost) jobs are re-published immediately.

Revision ID: 20261231_0030
Revises: 20261231_0027
"""

from alembic import op

revision: str = "20261231_0030"
down_revision: str | None = "20261231_0028"
branch_labels = None
depends_on = None

_NEW = """
CREATE FUNCTION sweep_stale_jobs(
    p_queued_after_seconds integer, p_running_after_seconds integer, p_limit integer
)
RETURNS TABLE(
    job_id uuid, tenant_id uuid, workspace_id uuid, job_type text, job_payload jsonb,
    job_attempts integer, outcome text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    RETURN QUERY
    WITH dead AS (
        UPDATE jobs SET status = 'dead_lettered', last_error_code = 'worker_lost',
            finished_at = now(), updated_at = now()
        WHERE status = 'running' AND attempts >= max_attempts
          AND updated_at < now() - make_interval(secs => p_running_after_seconds)
        RETURNING id, tenant_id, workspace_id, type, payload, attempts
    )
    SELECT d.id, d.tenant_id, d.workspace_id, d.type::text, d.payload, d.attempts,
           'dead_lettered'::text FROM dead d;
    RETURN QUERY
    WITH lost AS (
        UPDATE jobs SET status = 'queued', next_run_at = now(), updated_at = now(),
            last_error_code = 'worker_lost'
        WHERE status = 'running' AND attempts < max_attempts
          AND updated_at < now() - make_interval(secs => p_running_after_seconds)
        RETURNING id, tenant_id, workspace_id, type, payload, attempts
    )
    SELECT l.id, l.tenant_id, l.workspace_id, l.type::text, l.payload, l.attempts,
           'requeued'::text FROM lost l;
    RETURN QUERY
    WITH picked AS (
        SELECT j.id FROM jobs j
        WHERE j.status = 'queued' AND j.next_run_at <= now()
          AND j.updated_at < now() - make_interval(secs => p_queued_after_seconds)
        ORDER BY j.next_run_at LIMIT least(greatest(p_limit, 1), 1000)
        FOR UPDATE SKIP LOCKED
    ), bumped AS (
        UPDATE jobs u SET updated_at = now() FROM picked WHERE u.id = picked.id
        RETURNING u.id, u.tenant_id, u.workspace_id, u.type, u.payload, u.attempts
    )
    SELECT b.id, b.tenant_id, b.workspace_id, b.type::text, b.payload, b.attempts,
           'queued'::text FROM bumped b;
END
$$
"""

_OLD = """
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

_SIG = "sweep_stale_jobs(integer, integer, integer)"


def _install(body: str) -> None:
    op.execute(f"DROP FUNCTION IF EXISTS {_SIG}")
    op.execute(body)
    op.execute(f"REVOKE ALL ON FUNCTION {_SIG} FROM PUBLIC")
    op.execute(f"GRANT EXECUTE ON FUNCTION {_SIG} TO aura_runtime")


def upgrade() -> None:
    _install(_NEW)


def downgrade() -> None:
    _install(_OLD)
