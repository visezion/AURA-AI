"""Agent runtime: bounded, allow-listed, auditable execution of versioned agent profiles.

Every step (tool call, gateway call, validation, persistence) is numbered, bounded by the
profile's ``max_steps``, preceded by an emergency-stop check for capability ``ai`` (unknown
state counts as stopped), timed out, and recorded in ``agent_steps`` with redacted scalar
metadata only. Prompts and model output are never stored here. Model output and retrieved
content are untrusted data; tools are granted per run and default-deny.
"""

import asyncio
import json
import logging
import re
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, Protocol
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.agents.profiles import AgentProfile
from app.core.authentication import IdentityPrincipal
from app.core.config import Settings
from app.core.emergency import is_stopped_in_transaction
from app.core.logging import is_sensitive_key, redact_text
from app.core.tenancy import tenant_transaction
from app.gateway.contracts import GatewayRequest, GatewayResult, Message
from app.models import StopCapability

logger = logging.getLogger("aura.agents")

IDENTITY_AUDIENCE = "aura-run"
_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)


class RunError(Exception):
    """Deterministic run failure; ``code`` is stored on the run, the message never is."""

    status = "failed"

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


class RunBlocked(RunError):
    status = "blocked"


@dataclass(frozen=True)
class ToolResult:
    data: Any
    metadata: Mapping[str, Any] = field(default_factory=dict)


ToolFunction = Callable[["RunContext", Mapping[str, Any]], Awaitable[ToolResult]]


class GatewayCaller(Protocol):
    async def generate(
        self, session: AsyncSession, identity: IdentityPrincipal, request: GatewayRequest
    ) -> GatewayResult: ...


class DefaultGatewayCaller:
    """Calls the AI Gateway service, which authorizes, routes, meters and ledgers."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings

    async def generate(
        self, session: AsyncSession, identity: IdentityPrincipal, request: GatewayRequest
    ) -> GatewayResult:
        from app.api.routes.ai_gateway import get_gateway_runtime
        from app.gateway import service

        async with asynccontextmanager(get_gateway_runtime)(self._settings) as runtime:
            return await service.generate(session, identity, request, runtime, self._settings)


def safe_metadata(metadata: Mapping[str, Any] | None) -> dict[str, Any]:
    """Keep small scalars only; drop sensitive keys and redact secret-looking strings."""
    clean: dict[str, Any] = {}
    for key, value in (metadata or {}).items():
        if len(clean) >= 20 or is_sensitive_key(str(key)):
            continue
        if isinstance(value, bool | int | float) or value is None:
            clean[str(key)[:60]] = value
        elif isinstance(value, str):
            clean[str(key)[:60]] = redact_text(value)[:200]
    return clean


def parse_model_json(result: GatewayResult) -> Any:
    """Return parsed JSON from a gateway result or raise ``ValueError`` (untrusted data)."""
    if result.json_output is not None:
        return result.json_output
    if not result.text:
        raise ValueError("empty model output")
    return json.loads(_FENCE.sub("", result.text.strip()))


@dataclass
class RunContext:
    session_factory: async_sessionmaker[AsyncSession]
    settings: Settings
    tenant_id: UUID
    workspace_id: UUID
    run_id: UUID
    profile: AgentProfile
    identity: IdentityPrincipal
    requested_by_user_id: UUID
    input: dict[str, Any]
    gateway: GatewayCaller
    tools: Mapping[str, ToolFunction]
    grants: frozenset[str]
    seq: int = 0
    gateway_request_ids: list[str] = field(default_factory=list)
    services: dict[str, Any] = field(default_factory=dict)  # injected collaborators (tests)

    @property
    def product_id(self) -> UUID:
        return UUID(str(self.input["product_id"]))

    # ------------------------------------------------------------------ guards
    async def _check_stop(self) -> None:
        try:
            async with self.session_factory() as session:
                async with tenant_transaction(session, self.tenant_id, self.workspace_id):
                    stopped = await is_stopped_in_transaction(
                        session, self.tenant_id, StopCapability.AI
                    )
        except Exception:
            stopped = True  # fail closed
        if stopped:
            raise RunBlocked("emergency_stop")

    async def _record(
        self,
        seq: int,
        kind: str,
        key: str,
        status: str,
        error_code: str | None,
        duration_ms: int,
        metadata: Mapping[str, Any] | None,
    ) -> None:
        async with self.session_factory() as session:
            async with tenant_transaction(session, self.tenant_id, self.workspace_id):
                await session.execute(
                    text(
                        "INSERT INTO agent_steps (id, tenant_id, workspace_id, run_id, seq, kind, "
                        "tool_key, status, error_code, duration_ms, step_metadata) VALUES "
                        "(gen_random_uuid(), :t, :w, :run, :seq, :kind, :key, :status, :code, "
                        ":ms, CAST(:meta AS jsonb))"
                    ),
                    {
                        "t": self.tenant_id,
                        "w": self.workspace_id,
                        "run": self.run_id,
                        "seq": seq,
                        "kind": kind,
                        "key": key[:80],
                        "status": status,
                        "code": error_code,
                        "ms": duration_ms,
                        "meta": json.dumps(safe_metadata(metadata)),
                    },
                )
                await session.execute(
                    text(
                        "UPDATE agent_runs SET step_count = :seq, "
                        "gateway_request_ids = CAST(:ids AS jsonb), updated_at = now() "
                        "WHERE id = :run AND tenant_id = :t"
                    ),
                    {
                        "seq": seq,
                        "ids": json.dumps(self.gateway_request_ids),
                        "run": self.run_id,
                        "t": self.tenant_id,
                    },
                )

    async def step(
        self,
        kind: str,
        key: str,
        action: Callable[[], Awaitable[tuple[Any, Mapping[str, Any]]]],
    ) -> Any:
        """Run one bounded, stop-checked, timed and recorded step; returns the action's value."""
        if self.seq >= self.profile.max_steps:
            raise RunError("step_limit_exceeded")
        self.seq += 1
        seq = self.seq
        try:
            await self._check_stop()
        except RunBlocked:
            await self._record(seq, kind, key, "blocked", "emergency_stop", 0, None)
            raise
        started = time.monotonic()
        try:
            value, metadata = await asyncio.wait_for(
                action(), timeout=self.profile.step_timeout_seconds
            )
        except TimeoutError as exc:
            await self._record(seq, kind, key, "failed", "step_timeout", _ms(started), None)
            raise RunError("step_timeout") from exc
        except Exception as exc:
            code = _error_code(exc)
            await self._record(seq, kind, key, "failed", code, _ms(started), None)
            raise
        await self._record(seq, kind, key, "succeeded", None, _ms(started), metadata)
        return value

    # ------------------------------------------------------------------ capabilities
    async def call_tool(self, key: str, args: Mapping[str, Any] | None = None) -> Any:
        """Invoke an allow-listed tool. A tool outside the profile or the run's grants is
        refused and the refusal is recorded."""
        function = self.tools.get(key)
        if function is None or key not in self.profile.allowed_tools or key not in self.grants:
            self.seq += 1
            await self._record(self.seq, "tool", key, "blocked", "tool_not_granted", 0, None)
            raise RunError("tool_not_granted")

        async def action() -> tuple[Any, Mapping[str, Any]]:
            result = await function(self, args or {})
            return result.data, result.metadata

        return await self.step("tool", key, action)

    async def llm(
        self,
        step_key: str,
        messages: Sequence[Message],
        *,
        profile: AgentProfile | None = None,
        max_output_tokens: int | None = None,
        json_schema: dict[str, Any] | None = None,
    ) -> GatewayResult:
        """One gateway call under ``profile`` (default: the run's profile), JSON output."""
        used = profile or self.profile
        seq = self.seq + 1  # the step() below will take exactly this number

        async def action() -> tuple[GatewayResult, Mapping[str, Any]]:
            request = GatewayRequest(
                tenant_id=self.tenant_id,
                workspace_id=self.workspace_id,
                agent_key=used.key,
                task_class=used.task_class,
                capabilities=used.capabilities,
                data_classification=used.data_classification,
                messages=tuple(messages),
                max_output_tokens=max_output_tokens or used.max_output_tokens,
                temperature=used.temperature,
                quality_target=used.quality_target,
                idempotency_key=f"agent:{self.run_id}:{seq}",
                json_schema=json_schema,
            )
            async with self.session_factory() as session:
                result = await self.gateway.generate(session, self.identity, request)
            self.gateway_request_ids.append(str(result.request_id))
            return result, {
                "agent_key": used.key,
                "profile_version": used.version,
                "model": result.model,
                "input_tokens": result.usage.input_tokens,
                "output_tokens": result.usage.output_tokens,
                "gateway_request_id": str(result.request_id),
            }

        return await self.step("llm", step_key, action)

    async def local(self, kind: str, key: str, action: Callable[[], Awaitable[Any]]) -> Any:
        """A validation/persistence step that is bounded and recorded like any other."""

        async def wrapped() -> tuple[Any, Mapping[str, Any]]:
            value = await action()
            return value, getattr(value, "step_metadata", {}) or {}

        return await self.step(kind, key, wrapped)


def _ms(started: float) -> int:
    return int((time.monotonic() - started) * 1000)


def _error_code(exc: BaseException) -> str:
    code = getattr(exc, "code", None)
    if isinstance(code, str):
        return code[:80]
    kind = getattr(exc, "kind", None)
    if kind is not None:
        return f"gateway_{getattr(kind, 'value', kind)}"[:80]
    return type(exc).__name__[:80]
