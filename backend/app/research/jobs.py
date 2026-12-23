"""``research.run`` job: executes the linked agent run, then mirrors its outcome onto the
research run, settles the quota reservation and audits the result."""

import dataclasses
import logging
from typing import Any
from uuid import UUID

from sqlalchemy import text

import app.research.tools  # noqa: F401 - registers research tools
from app.agents.jobs import AgentFunction, execute_agent_run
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
    if row.status != "queued":
        if row.status == "running":  # crashed mid-run: never re-execute
            await _settle(
                context, run_id, row.requested_by_user_id, row.reservation_id, "failed",
                "interrupted",
            )  # fmt: skip
        return

    status, code = "failed", "internal_error"
    try:
        await execute_agent_run(
            dataclasses.replace(context, payload={"run_id": str(row.agent_run_id)}),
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
                        {"id": row.agent_run_id, "t": t, "w": w},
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


@register_handler("research.run", capability=StopCapability.AI, max_attempts=1)
async def handle_research_run(context: JobContext) -> None:
    await execute_research_run(context)
