"""Durable tenant-aware jobs (ADR-005).

PostgreSQL is the system of record. Celery/Valkey only carries ``(job_id, tenant_id,
workspace_id)`` hints: a lost or duplicated message is harmless because the worker re-reads
and atomically claims the row, and the sweeper re-publishes stale queued jobs (outbox-style
recovery). Payloads hold identifiers only, never secrets.
"""

import asyncio
import json
import logging
import random
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from uuid import UUID, uuid4

from redis.asyncio import Redis
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.audit import write_audit_event
from app.core.cache import tenant_only_key
from app.core.config import Settings, get_settings
from app.core.emergency import is_stopped_in_transaction
from app.core.entitlements import IdempotencyConflictError
from app.core.logging import is_sensitive_key
from app.core.metrics import JOBS
from app.core.tenancy import RUNTIME_DATABASE_ROLE, tenant_transaction
from app.models import StopCapability

logger = logging.getLogger("aura.jobs")

JOB_TYPE_PATTERN = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$")
MAX_PAYLOAD_BYTES = 8 * 1024
STOP_POSTPONE_SECONDS = 60
SLOT_POSTPONE_SECONDS = (5, 20)

SEMAPHORE_ACQUIRE_LUA = """
local t = redis.call('TIME')
local now = tonumber(t[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) then return 0 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[3])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]) + 1)
return 1
"""


class JobError(Exception):
    """Base for handler errors; ``code`` is stored, the message never is."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


class JobRetryableError(JobError):
    """Transient failure: retried with backoff until max_attempts, then dead-lettered."""


class JobPermanentError(JobError):
    """Non-retryable failure: the job is marked failed immediately."""


class InvalidJobError(ValueError):
    pass


@dataclass(frozen=True)
class JobContext:
    job_id: UUID
    tenant_id: UUID
    workspace_id: UUID
    job_type: str
    payload_version: int
    payload: dict[str, Any]
    attempt: int
    session_factory: async_sessionmaker[AsyncSession]

    async def is_cancelled(self) -> bool:
        async with self.session_factory() as session:
            async with tenant_transaction(session, self.tenant_id, self.workspace_id):
                row = await session.execute(
                    text("SELECT cancel_requested FROM jobs WHERE id = :id"), {"id": self.job_id}
                )
                return bool(row.scalar_one_or_none())


Handler = Callable[[JobContext], Awaitable[None]]
# Runs under tenant context after a job is dead-lettered (attempts exhausted or worker lost) so
# the handler's domain rows never stay ``running`` forever. Must be idempotent.
DeadLetterHook = Callable[[JobContext], Awaitable[None]]


@dataclass(frozen=True)
class HandlerSpec:
    handler: Handler
    capability: StopCapability
    max_attempts: int | None
    on_dead_letter: DeadLetterHook | None = None


HANDLERS: dict[str, HandlerSpec] = {}


def register_handler(
    job_type: str,
    *,
    capability: StopCapability = StopCapability.JOBS,
    max_attempts: int | None = None,
    on_dead_letter: DeadLetterHook | None = None,
) -> Callable[[Handler], Handler]:
    if not JOB_TYPE_PATTERN.fullmatch(job_type):
        raise InvalidJobError("job type must look like 'domain.action'")

    def decorator(handler: Handler) -> Handler:
        if job_type in HANDLERS:
            raise InvalidJobError(f"duplicate handler for {job_type}")
        HANDLERS[job_type] = HandlerSpec(handler, capability, max_attempts, on_dead_letter)
        return handler

    return decorator


# --- publishing -------------------------------------------------------------------------


async def publish_job(
    job_id: UUID, tenant_id: UUID, workspace_id: UUID, *, countdown: int = 0
) -> None:
    """Send the Celery hint. Runs the blocking broker call in a worker thread."""
    from app.worker.celery_app import celery_app

    await asyncio.to_thread(
        celery_app.send_task,
        "aura.run_job",
        args=[str(job_id), str(tenant_id), str(workspace_id)],
        countdown=max(0, int(countdown)),
    )


Publisher = Callable[..., Awaitable[None]]


# --- enqueue / cancel -------------------------------------------------------------------


def _validate_payload(payload: dict[str, Any]) -> str:
    def walk(value: Any) -> None:
        if isinstance(value, dict):
            for key, item in value.items():
                if is_sensitive_key(str(key)):
                    raise InvalidJobError("job payloads must not carry secrets or credentials")
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    walk(payload)
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    if len(encoded.encode()) > MAX_PAYLOAD_BYTES:
        raise InvalidJobError("job payload is too large; store identifiers only")
    return encoded


@dataclass(frozen=True)
class EnqueuedJob:
    job_id: UUID
    status: str
    idempotent_replay: bool


async def enqueue_job(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    type: str,  # noqa: A002 - matches the documented contract
    payload: dict[str, Any],
    idempotency_key: str,
    *,
    payload_version: int = 1,
    max_attempts: int | None = None,
    actor_user_id: UUID | None = None,
    publisher: Publisher | None = None,
    run_at: datetime | None = None,
) -> EnqueuedJob:
    """Insert the job row, commit, then publish. A failed publish leaves a queued row that the
    sweeper recovers; it never loses the job."""
    if not JOB_TYPE_PATTERN.fullmatch(type):
        raise InvalidJobError("invalid job type")
    if not idempotency_key.strip() or len(idempotency_key) > 160:
        raise InvalidJobError("idempotency_key is required (max 160 chars)")
    encoded = _validate_payload(payload)
    attempts_cap = max_attempts or get_settings().jobs_default_max_attempts

    job_id = uuid4()
    async with tenant_transaction(session, tenant_id, workspace_id):
        created = (
            await session.execute(
                text(
                    "INSERT INTO jobs (id, tenant_id, workspace_id, type, payload_version, "
                    "payload, idempotency_key, max_attempts, next_run_at) VALUES (:id, "
                    ":tenant_id, :workspace_id, :type, :payload_version, CAST(:payload AS jsonb), "
                    ":idempotency_key, :max_attempts, COALESCE(:run_at, now())) "
                    "ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING id, status"
                ),
                {
                    "id": job_id,
                    "tenant_id": tenant_id,
                    "workspace_id": workspace_id,
                    "type": type,
                    "payload_version": payload_version,
                    "payload": encoded,
                    "idempotency_key": idempotency_key,
                    "max_attempts": attempts_cap,
                    "run_at": run_at,
                },
            )
        ).one_or_none()
        replay = created is None
        if created is None:
            existing = (
                await session.execute(
                    text(
                        "SELECT id, status, type, payload, workspace_id FROM jobs "
                        "WHERE tenant_id = :tenant_id AND idempotency_key = :key"
                    ),
                    {"tenant_id": tenant_id, "key": idempotency_key},
                )
            ).one()
            stored = existing.payload
            stored = json.loads(stored) if isinstance(stored, str) else stored
            if (
                existing.type != type
                or existing.workspace_id != workspace_id
                or json.dumps(stored, sort_keys=True, separators=(",", ":")) != encoded
            ):
                raise IdempotencyConflictError
            created = existing
        elif actor_user_id is not None:
            await write_audit_event(
                session,
                tenant_id=tenant_id,
                workspace_id=workspace_id,
                actor_user_id=actor_user_id,
                action="job.enqueued",
                resource_type="job",
                resource_id=created.id,
                idempotency_key=idempotency_key,
            )
    if created.status == "queued":
        delay = 0
        if run_at is not None:
            delay = max(0, int((run_at - datetime.now(UTC)).total_seconds()))
        await _safe_publish(
            publisher or publish_job, created.id, tenant_id, workspace_id, countdown=delay
        )
    return EnqueuedJob(created.id, created.status, replay)


async def _safe_publish(
    publisher: Publisher, job_id: UUID, tenant_id: UUID, workspace_id: UUID, **kwargs: Any
) -> bool:
    try:
        await publisher(job_id, tenant_id, workspace_id, **kwargs)
    except Exception:
        # The durable row is authoritative; the sweeper re-publishes it.
        logger.warning("job publish failed; sweeper will recover", extra={"job_id": str(job_id)})
        return False
    return True


async def cancel_job(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    job_id: UUID,
    *,
    actor_user_id: UUID,
    idempotency_key: str,
) -> str | None:
    """Queued jobs become cancelled; running jobs get cancel_requested for cooperative stop.
    Returns the resulting status or None when no such job exists in this scope."""
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    "UPDATE jobs SET updated_at = now(), "
                    "cancel_requested = (status IN ('queued', 'running')) OR cancel_requested, "
                    "status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END, "
                    "finished_at = CASE WHEN status = 'queued' THEN now() ELSE finished_at END "
                    "WHERE id = :id AND tenant_id = :tenant_id AND workspace_id = :workspace_id "
                    "RETURNING id, status"
                ),
                {"id": job_id, "tenant_id": tenant_id, "workspace_id": workspace_id},
            )
        ).one_or_none()
        if row is None:
            return None
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=actor_user_id,
            action="job.cancel_requested",
            resource_type="job",
            resource_id=job_id,
            idempotency_key=idempotency_key,
        )
        return row.status


# --- worker-side execution --------------------------------------------------------------


def backoff_seconds(settings: Settings, attempt: int) -> int:
    base = min(
        settings.jobs_retry_max_seconds, settings.jobs_retry_base_seconds * 2 ** max(0, attempt - 1)
    )
    return int(base * random.uniform(0.8, 1.2))  # noqa: S311 - jitter, not security


async def acquire_slot(redis: Redis, settings: Settings, tenant_id: UUID, job_id: UUID) -> bool:
    key = tenant_only_key(tenant_id, "jobsem", "slots")
    result = await redis.eval(  # type: ignore[misc]
        SEMAPHORE_ACQUIRE_LUA,
        1,
        key,
        settings.jobs_tenant_concurrency,
        settings.jobs_slot_ttl_seconds,
        str(job_id),
    )
    return bool(result)


async def release_slot(redis: Redis, tenant_id: UUID, job_id: UUID) -> None:
    try:
        await redis.zrem(tenant_only_key(tenant_id, "jobsem", "slots"), str(job_id))
    except Exception:
        logger.warning("slot release failed; TTL will expire it", extra={"job_id": str(job_id)})


async def _postpone(
    session_factory: async_sessionmaker[AsyncSession],
    tenant_id: UUID,
    workspace_id: UUID,
    job_id: UUID,
    seconds: int,
    code: str,
) -> None:
    async with session_factory() as session:
        async with tenant_transaction(session, tenant_id, workspace_id):
            await session.execute(
                text(
                    "UPDATE jobs SET next_run_at = now() + make_interval(secs => :s), "
                    "last_error_code = :code, updated_at = now() "
                    "WHERE id = :id AND status = 'queued'"
                ),
                {"s": seconds, "code": code, "id": job_id},
            )


async def execute_job(
    job_id: UUID,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    session_factory: async_sessionmaker[AsyncSession],
    redis: Redis,
    settings: Settings,
    publisher: Publisher = publish_job,
) -> str:
    """Run one delivery of a job; returns an outcome label (also used as a metric label)."""
    async with session_factory() as session:
        async with tenant_transaction(session, tenant_id, workspace_id):
            row = (
                await session.execute(
                    text(
                        "SELECT type, payload, payload_version, status, attempts, "
                        "next_run_at <= now() AS due FROM jobs "
                        "WHERE id = :id AND tenant_id = :tenant_id "
                        "AND workspace_id = :workspace_id"
                    ),
                    {"id": job_id, "tenant_id": tenant_id, "workspace_id": workspace_id},
                )
            ).one_or_none()
    if row is None or row.status != "queued" or not row.due:
        return "skipped"

    spec = HANDLERS.get(row.type)
    metric_type = row.type if spec else "unknown"
    if spec is None:
        await _finish(
            session_factory, tenant_id, workspace_id, job_id, "failed", "unknown_job_type"
        )
        JOBS.labels(metric_type, "failed").inc()
        return "failed"

    # Emergency stop: unknown state counts as stopped (fail closed).
    try:
        async with session_factory() as session:
            async with tenant_transaction(session, tenant_id, workspace_id):
                stopped = await is_stopped_in_transaction(
                    session, tenant_id, StopCapability.JOBS
                ) or await is_stopped_in_transaction(session, tenant_id, spec.capability)
    except Exception:
        stopped = True
    if stopped:
        await _postpone(
            session_factory,
            tenant_id,
            workspace_id,
            job_id,
            STOP_POSTPONE_SECONDS,
            "emergency_stop",
        )
        await _safe_publish(
            publisher, job_id, tenant_id, workspace_id, countdown=STOP_POSTPONE_SECONDS
        )
        JOBS.labels(metric_type, "stopped").inc()
        return "stopped"

    try:
        acquired = await acquire_slot(redis, settings, tenant_id, job_id)
    except Exception:
        acquired = False  # Valkey unavailable: do not exceed the cap; retry shortly.
    if not acquired:
        delay = random.randint(*SLOT_POSTPONE_SECONDS)  # noqa: S311
        await _postpone(session_factory, tenant_id, workspace_id, job_id, delay, "tenant_busy")
        await _safe_publish(publisher, job_id, tenant_id, workspace_id, countdown=delay)
        JOBS.labels(metric_type, "throttled").inc()
        return "throttled"

    try:
        async with session_factory() as session:
            async with tenant_transaction(session, tenant_id, workspace_id):
                claimed = (
                    await session.execute(
                        text(
                            "UPDATE jobs SET status = 'running', attempts = attempts + 1, "
                            "started_at = COALESCE(started_at, now()), updated_at = now(), "
                            "last_error_code = NULL WHERE id = :id AND status = 'queued' "
                            "AND next_run_at <= now() RETURNING attempts, max_attempts"
                        ),
                        {"id": job_id},
                    )
                ).one_or_none()
        if claimed is None:
            return "skipped"
        payload = row.payload
        payload = json.loads(payload) if isinstance(payload, str) else payload
        context = JobContext(
            job_id, tenant_id, workspace_id, row.type, row.payload_version, payload,
            claimed.attempts, session_factory,
        )  # fmt: skip
        heartbeat = asyncio.create_task(
            _heartbeat(session_factory, tenant_id, workspace_id, job_id, settings)
        )
        try:
            await spec.handler(context)
        except JobPermanentError as exc:
            await _finish(session_factory, tenant_id, workspace_id, job_id, "failed", exc.code)
            outcome = "failed"
        except Exception as exc:
            code = exc.code if isinstance(exc, JobError) else "handler_error"
            logger.warning(
                "job handler failed",
                extra={"job_id": str(job_id), "job_type": row.type, "error_code": code},
            )
            max_attempts = spec.max_attempts or claimed.max_attempts
            if claimed.attempts >= max_attempts:
                await _finish(
                    session_factory, tenant_id, workspace_id, job_id, "dead_lettered", code
                )
                await run_dead_letter_hook(spec, context)
                outcome = "dead_lettered"
            else:
                delay = backoff_seconds(settings, claimed.attempts)
                await _requeue(session_factory, tenant_id, workspace_id, job_id, delay, code)
                await _safe_publish(publisher, job_id, tenant_id, workspace_id, countdown=delay)
                outcome = "retry"
        else:
            await _finish(session_factory, tenant_id, workspace_id, job_id, "succeeded", None)
            outcome = "succeeded"
        finally:
            heartbeat.cancel()
        JOBS.labels(metric_type, outcome).inc()
        return outcome
    finally:
        await release_slot(redis, tenant_id, job_id)


async def _finish(
    session_factory: async_sessionmaker[AsyncSession],
    tenant_id: UUID,
    workspace_id: UUID,
    job_id: UUID,
    status: str,
    error_code: str | None,
) -> None:
    """Terminal transition; a pending cancel request turns success into cancelled."""
    async with session_factory() as session:
        async with tenant_transaction(session, tenant_id, workspace_id):
            await session.execute(
                text(
                    "UPDATE jobs SET status = CASE WHEN CAST(:status AS text) = 'succeeded' "
                    "AND cancel_requested THEN 'cancelled' ELSE CAST(:status AS text) END, "
                    "last_error_code = :code, finished_at = now(), updated_at = now() "
                    "WHERE id = :id AND status IN ('queued', 'running')"
                ),
                {"status": status, "code": error_code, "id": job_id},
            )


async def _requeue(
    session_factory: async_sessionmaker[AsyncSession],
    tenant_id: UUID,
    workspace_id: UUID,
    job_id: UUID,
    delay: int,
    code: str,
) -> None:
    async with session_factory() as session:
        async with tenant_transaction(session, tenant_id, workspace_id):
            await session.execute(
                text(
                    "UPDATE jobs SET status = CASE WHEN cancel_requested THEN 'cancelled' "
                    "ELSE 'queued' END, next_run_at = now() + make_interval(secs => :delay), "
                    "last_error_code = :code, updated_at = now() "
                    "WHERE id = :id AND status = 'running'"
                ),
                {"delay": delay, "code": code, "id": job_id},
            )


async def _heartbeat(
    session_factory: async_sessionmaker[AsyncSession],
    tenant_id: UUID,
    workspace_id: UUID,
    job_id: UUID,
    settings: Settings,
) -> None:
    """Touch ``updated_at`` while the handler runs so the sweeper can use a short staleness bound
    (a dead worker stops beating) instead of the longest legitimate run."""
    while True:
        await asyncio.sleep(settings.jobs_heartbeat_seconds)
        try:
            async with session_factory() as session:
                async with tenant_transaction(session, tenant_id, workspace_id):
                    await session.execute(
                        text(
                            "UPDATE jobs SET updated_at = now() "
                            "WHERE id = :id AND status = 'running'"
                        ),
                        {"id": job_id},
                    )
        except Exception:
            logger.warning("job heartbeat failed", extra={"job_id": str(job_id)})


async def run_dead_letter_hook(spec: HandlerSpec, context: JobContext) -> None:
    """Settle domain rows of a dead-lettered job under its own tenant context (never raises)."""
    if spec.on_dead_letter is None:
        return
    try:
        await spec.on_dead_letter(context)
    except Exception:
        logger.warning(
            "dead-letter settlement failed",
            extra={"job_id": str(context.job_id), "job_type": context.job_type},
        )


async def sweep_stale_jobs(
    session_factory: async_sessionmaker[AsyncSession],
    settings: Settings,
    *,
    publisher: Publisher = publish_job,
    limit: int = 200,
) -> int:
    """Recover jobs whose publish was lost or whose worker died; returns the recovered count.

    The SQL function returns identifiers only. Requeued/stale jobs are re-published; jobs it
    dead-lettered (worker lost on the last attempt) get their handler's ``on_dead_letter``
    settlement, run per job under that job's tenant and workspace."""
    async with session_factory() as session:
        async with session.begin():
            await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
            rows = (
                await session.execute(
                    text(
                        "SELECT job_id, tenant_id, workspace_id, job_type, job_payload, "
                        "job_attempts, outcome FROM sweep_stale_jobs(:q, :r, :n)"
                    ),
                    {
                        "q": settings.jobs_stale_after_seconds,
                        "r": settings.jobs_running_stale_seconds,
                        "n": limit,
                    },
                )
            ).all()
    for row in rows:
        if row.outcome != "dead_lettered":
            await _safe_publish(publisher, row.job_id, row.tenant_id, row.workspace_id)
            continue
        spec = HANDLERS.get(row.job_type)
        if spec is None:
            continue
        payload = row.job_payload
        payload = json.loads(payload) if isinstance(payload, str) else payload
        await run_dead_letter_hook(
            spec,
            JobContext(
                row.job_id,
                row.tenant_id,
                row.workspace_id,
                row.job_type,
                1,
                payload or {},
                row.job_attempts,
                session_factory,
            ),  # fmt: skip
        )
    return len(rows)
