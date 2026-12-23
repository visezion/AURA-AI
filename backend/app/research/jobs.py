"""``research.run`` job: executes the linked agent run, then mirrors its outcome onto the
research run, settles the quota reservation and audits the result."""

import dataclasses
import logging
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text

import app.research.tools  # noqa: F401 - registers research tools
from app.agents.jobs import AgentFunction, execute_agent_run, finish_agent_run
from app.agents.runtime import GatewayCaller
from app.core.audit import write_audit_event
from app.core.entitlements import commit_reservation
from app.core.jobs import JobContext, JobPermanentError, register_handler
from app.core.tenancy import tenant_transaction
from app.models import StopCapability
from app.research.agents import run_research
from app.research.service import KINDS, release_reservation

logger = logging.getLogger("aura.research")

IMPLEMENTATIONS: dict[str, AgentFunction] = {f"research.{kind}": run_research for kind in KINDS}
_TERMINAL = {"succeeded", "failed", "blocked", "cancelled"}
RETRY_SUFFIX = ":retry1"


def next_retry_key(key: str) -> str | None:
    """Deterministic idempotency key of the single automatic retry; ``None`` once used."""
    if key.endswith(RETRY_SUFFIX):
        return None
    return key[: 160 - len(RETRY_SUFFIX)] + RETRY_SUFFIX


async def _begin_retry(context: JobContext, run_id: UUID, agent_run_id: UUID) -> UUID | None:
    """Worker loss on a research run: settle the interrupted agent run and create a fresh one
    for the same input under ``<orig>:retry1``, repointing the research run at it.

    Safe because research only reads (search, guarded fetch) and calls the gateway, whose
    requests are keyed per agent run (``agent:{run_id}:{step}``) so the new run never replays
    or double-charges the lost run's keys; findings are persisted only on success. Returns the
    new agent run id, or ``None`` when the retry was already used."""
    t, w = context.tenant_id, context.workspace_id
    async with context.session_factory() as session:
        async with tenant_transaction(session, t, w):
            old = (
                await session.execute(
                    text(
                        "SELECT idempotency_key, requested_by_user_id FROM agent_runs "
                        "WHERE id = :id AND tenant_id = :t AND workspace_id = :w FOR UPDATE"
                    ),
                    {"id": agent_run_id, "t": t, "w": w},
                )
            ).one_or_none()
            if old is None:
                return None
            retry_key = next_retry_key(old.idempotency_key)
            if retry_key is None:
                return None
            interrupted = await session.execute(
                text(
                    "UPDATE agent_runs SET status = 'failed', error_code = 'interrupted', "
                    "finished_at = now(), updated_at = now() WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w AND status IN ('queued', 'running')"
                ),
                {"id": agent_run_id, "t": t, "w": w},
            )
            if interrupted.rowcount:
                await write_audit_event(
                    session, tenant_id=t, workspace_id=w, actor_user_id=old.requested_by_user_id,
                    action="agent.run.failed", resource_type="agent_run",
                    resource_id=agent_run_id, idempotency_key=f"agent-run:{agent_run_id}:finish",
                )  # fmt: skip
            await session.execute(
                text(
                    "INSERT INTO agent_runs (id, tenant_id, workspace_id, agent_key, "
                    "profile_version, product_id, input, requested_by_user_id, "
                    "requester_issuer, requester_subject, idempotency_key) "
                    "SELECT :new, tenant_id, workspace_id, agent_key, profile_version, "
                    "product_id, input, requested_by_user_id, requester_issuer, "
                    "requester_subject, :k FROM agent_runs WHERE id = :old AND tenant_id = :t "
                    "AND workspace_id = :w ON CONFLICT (tenant_id, idempotency_key) DO NOTHING"
                ),
                {"new": uuid4(), "k": retry_key, "old": agent_run_id, "t": t, "w": w},
            )
            new_id = (
                await session.execute(
                    text("SELECT id FROM agent_runs WHERE tenant_id = :t AND idempotency_key = :k"),
                    {"t": t, "k": retry_key},
                )
            ).scalar_one()
            await session.execute(
                text(
                    "UPDATE research_runs SET agent_run_id = :a, updated_at = now() "
                    "WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                ),
                {"a": new_id, "id": run_id, "t": t, "w": w},
            )
            await write_audit_event(
                session, tenant_id=t, workspace_id=w, actor_user_id=old.requested_by_user_id,
                action="research.run.retried", resource_type="research_run",
                resource_id=run_id, idempotency_key=f"research-run:{run_id}:retry1",
            )  # fmt: skip
    return new_id


async def settle_interrupted_research(context: JobContext) -> None:
    """Dead-letter hook: settle a research run (and its agent run) left queued/running by a
    lost worker as failed/``interrupted`` and release its quota reservation."""
    run_id = UUID(str(context.payload["research_run_id"]))
    t, w = context.tenant_id, context.workspace_id
    async with context.session_factory() as session:
        async with tenant_transaction(session, t, w):
            row = (
                await session.execute(
                    text(
                        "SELECT agent_run_id, status, reservation_id, requested_by_user_id "
                        "FROM research_runs WHERE id = :id AND tenant_id = :t "
                        "AND workspace_id = :w"
                    ),
                    {"id": run_id, "t": t, "w": w},
                )
            ).one_or_none()
    if row is None or row.status not in ("queued", "running"):
        return
    await finish_agent_run(
        context, row.agent_run_id, row.requested_by_user_id, "failed", "interrupted"
    )
    await _settle(
        context, run_id, row.requested_by_user_id, row.reservation_id, "failed", "interrupted"
    )


async def _settle(
    context: JobContext,
    run_id: UUID,
    actor: UUID,
    reservation_id: UUID | None,
    status: str,
    code: str | None,
) -> None:
    t, w = context.tenant_id, context.workspace_id
    async with context.session_factory() as session:
        async with tenant_transaction(session, t, w):
            await session.execute(
                text(
                    "UPDATE research_runs SET status = :s, error_code = :c, finished_at = now(), "
                    "updated_at = now() WHERE id = :id AND tenant_id = :t AND workspace_id = :w "
                    "AND status IN ('queued', 'running')"
                ),
                {"s": status, "c": code, "id": run_id, "t": t, "w": w},
            )
            await write_audit_event(
                session, tenant_id=t, workspace_id=w, actor_user_id=actor,
                action=f"research.run.{status}", resource_type="research_run",
                resource_id=run_id, idempotency_key=f"research-run:{run_id}:finish",
            )  # fmt: skip
    if reservation_id is None:
        return
    async with context.session_factory() as session:
        if status == "succeeded":
            await commit_reservation(session, t, w, reservation_id)
        else:
            await release_reservation(session, t, w, reservation_id)


async def execute_research_run(
    context: JobContext,
    *,
    gateway: GatewayCaller | None = None,
    services: dict[str, Any] | None = None,
) -> None:
    run_id = UUID(str(context.payload["research_run_id"]))
    t, w = context.tenant_id, context.workspace_id
    async with context.session_factory() as session:
        async with tenant_transaction(session, t, w):
            row = (
                await session.execute(
                    text(
                        "SELECT agent_run_id, status, reservation_id, requested_by_user_id "
                        "FROM research_runs WHERE id = :id AND tenant_id = :t "
                        "AND workspace_id = :w FOR UPDATE"
                    ),
                    {"id": run_id, "t": t, "w": w},
                )
            ).one_or_none()
            if row is None:
                raise JobPermanentError("research_run_not_found")
            if row.status == "queued":
                await session.execute(
                    text(
                        "UPDATE research_runs SET status = 'running', started_at = now(), "
                        "updated_at = now() WHERE id = :id AND tenant_id = :t"
                    ),
                    {"id": run_id, "t": t},
                )
    agent_run_id = row.agent_run_id
    if row.status == "running":  # worker lost mid-run: one automatic retry on a fresh agent run
        agent_run_id = await _begin_retry(context, run_id, row.agent_run_id)
        if agent_run_id is None:
            await settle_interrupted_research(context)
            return
    elif row.status != "queued":
        return

    status, code = "failed", "internal_error"
    try:
        await execute_agent_run(
            dataclasses.replace(context, payload={"run_id": str(agent_run_id)}),
            gateway=gateway,
            services=services,
            implementations=IMPLEMENTATIONS,
        )
        async with context.session_factory() as session:
            async with tenant_transaction(session, t, w):
                agent = (
                    await session.execute(
                        text(
                            "SELECT status, error_code FROM agent_runs WHERE id = :id "
                            "AND tenant_id = :t AND workspace_id = :w"
                        ),
                        {"id": agent_run_id, "t": t, "w": w},
                    )
                ).one_or_none()
        if agent is not None and agent.status in _TERMINAL:
            status, code = agent.status, agent.error_code
        elif agent is not None:
            code = "interrupted"
    except Exception:
        logger.warning("research run failed", extra={"run_id": str(run_id)})
    if status == "cancelled":
        status = "failed"
    await _settle(context, run_id, row.requested_by_user_id, row.reservation_id, status, code)


@register_handler(
    "research.run",
    capability=StopCapability.AI,
    max_attempts=2,  # one automatic retry after worker loss (see _begin_retry)
    on_dead_letter=settle_interrupted_research,
)
async def handle_research_run(context: JobContext) -> None:
    await execute_research_run(context)
