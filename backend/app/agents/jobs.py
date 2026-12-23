"""``agent.run`` job: loads a queued run, executes its agent, records a deterministic outcome."""

import json
import logging
from collections.abc import Awaitable, Callable
from typing import Any
from uuid import UUID

from sqlalchemy import text

from app.agents.profiles import get_profile
from app.agents.runtime import (
    IDENTITY_AUDIENCE,
    DefaultGatewayCaller,
    GatewayCaller,
    RunBlocked,
    RunContext,
    RunError,
)
from app.agents.tools import TOOLS
from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.config import get_settings
from app.core.entitlements import EntitlementDeniedError
from app.core.jobs import JobContext, JobPermanentError, register_handler
from app.core.tenancy import tenant_transaction
from app.gateway.contracts import ErrorKind, GatewayError
from app.models import StopCapability

logger = logging.getLogger("aura.agents")

AgentFunction = Callable[[RunContext], Awaitable[None]]


def agent_implementations() -> dict[str, AgentFunction]:
    from app.campaigns.director import run_marketing_director
    from app.content.writer import run_content_writer

    return {
        "content.writer": run_content_writer,
        "marketing.director": run_marketing_director,
    }


def _outcome(exc: BaseException) -> tuple[str, str]:
    """Map an exception to (run status, error code) without leaking messages."""
    if isinstance(exc, RunError):
        return exc.status, exc.code
    if isinstance(exc, GatewayError):
        blocked = exc.kind in {ErrorKind.POLICY_BLOCKED, ErrorKind.QUOTA}
        return ("blocked" if blocked else "failed"), f"gateway_{exc.kind.value}"
    if isinstance(exc, AuthorizationDeniedError):
        return "blocked", "access_denied"
    if isinstance(exc, EntitlementDeniedError):
        return "blocked", exc.code[:80]
    if isinstance(exc, TimeoutError):
        return "failed", "step_timeout"
    return "failed", "internal_error"


async def _finish(
    context: JobContext, run_id: UUID, actor: UUID, status: str, code: str | None
) -> None:
    async with context.session_factory() as session:
        async with tenant_transaction(session, context.tenant_id, context.workspace_id):
            await session.execute(
                text(
                    "UPDATE agent_runs SET status = :s, error_code = :c, finished_at = now(), "
                    "updated_at = now() WHERE id = :id AND tenant_id = :t AND workspace_id = :w "
                    "AND status IN ('queued', 'running')"
                ),
                {
                    "s": status, "c": code, "id": run_id, "t": context.tenant_id,
                    "w": context.workspace_id,
                },
            )  # fmt: skip
            await write_audit_event(
                session,
                tenant_id=context.tenant_id,
                workspace_id=context.workspace_id,
                actor_user_id=actor,
                action=f"agent.run.{status}",
                resource_type="agent_run",
                resource_id=run_id,
                idempotency_key=f"agent-run:{run_id}:finish",
            )


async def execute_agent_run(
    context: JobContext,
    *,
    gateway: GatewayCaller | None = None,
    services: dict[str, Any] | None = None,
    implementations: dict[str, AgentFunction] | None = None,
) -> None:
    run_id = UUID(str(context.payload["run_id"]))
    t, w = context.tenant_id, context.workspace_id
    settings = get_settings()
    async with context.session_factory() as session:
        async with tenant_transaction(session, t, w):
            row = (
                await session.execute(
                    text(
                        "SELECT agent_key, profile_version, input, status, requested_by_user_id, "
                        "requester_issuer, requester_subject FROM agent_runs "
                        "WHERE id = :id AND tenant_id = :t AND workspace_id = :w FOR UPDATE"
                    ),
                    {"id": run_id, "t": t, "w": w},
                )
            ).one_or_none()
            if row is None:
                raise JobPermanentError("run_not_found")
            if row.status == "queued":
                await session.execute(
                    text(
                        "UPDATE agent_runs SET status = 'running', started_at = now(), "
                        "updated_at = now() WHERE id = :id AND tenant_id = :t"
                    ),
                    {"id": run_id, "t": t},
                )
    if row.status != "queued":
        if row.status == "running":  # crashed or redelivered mid-run: never re-execute
            await _finish(context, run_id, row.requested_by_user_id, "failed", "interrupted")
        return

    profile = get_profile(row.agent_key)
    implementation = (implementations or agent_implementations()).get(row.agent_key)
    if profile is None or implementation is None or profile.version != row.profile_version:
        await _finish(context, run_id, row.requested_by_user_id, "failed", "unknown_agent")
        return
    run_input = row.input if isinstance(row.input, dict) else json.loads(row.input)
    ctx = RunContext(
        session_factory=context.session_factory,
        settings=settings,
        tenant_id=t,
        workspace_id=w,
        run_id=run_id,
        profile=profile,
        identity=IdentityPrincipal(
            subject=row.requester_subject,
            issuer=row.requester_issuer,
            audience=IDENTITY_AUDIENCE,
        ),
        requested_by_user_id=row.requested_by_user_id,
        input=run_input,
        gateway=gateway or DefaultGatewayCaller(settings),
        tools=TOOLS,
        grants=profile.allowed_tools,
        services=services or {},
    )
    try:
        await implementation(ctx)
        status, code = "succeeded", None
    except Exception as exc:
        status, code = _outcome(exc)
        logger.warning(
            "agent run ended",
            extra={"run_id": str(run_id), "status": status, "error_code": code},
        )
    await _finish(context, run_id, row.requested_by_user_id, status, code)


async def settle_interrupted_agent_run(context: JobContext) -> None:
    """Dead-letter hook: a run left queued/running by a lost worker becomes failed/interrupted.

    ``agent.run`` is deliberately not auto-retried: callers (the console, campaign slots) hold
    the run id and the implementations persist drafts keyed by it, so a new run would orphan
    them. Campaign slots re-request generation on their own bounded retry loop; users can run
    again."""
    run_id = UUID(str(context.payload["run_id"]))
    async with context.session_factory() as session:
        async with tenant_transaction(session, context.tenant_id, context.workspace_id):
            row = (
                await session.execute(
                    text(
                        "SELECT status, requested_by_user_id FROM agent_runs WHERE id = :id "
                        "AND tenant_id = :t AND workspace_id = :w"
                    ),
                    {"id": run_id, "t": context.tenant_id, "w": context.workspace_id},
                )
            ).one_or_none()
    if row is not None and row.status in ("queued", "running"):
        await _finish(context, run_id, row.requested_by_user_id, "failed", "interrupted")


async def finish_agent_run(
    context: JobContext, run_id: UUID, actor: UUID, status: str, code: str | None
) -> None:
    await _finish(context, run_id, actor, status, code)


@register_handler(
    "agent.run",
    capability=StopCapability.AI,
    max_attempts=1,
    on_dead_letter=settle_interrupted_agent_run,
)
async def handle_agent_run(context: JobContext) -> None:
    await execute_agent_run(context)


__all__ = ["RunBlocked", "execute_agent_run", "handle_agent_run"]
