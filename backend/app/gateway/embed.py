"""AI Gateway ``embed`` operation (capability ``embeddings``).

Embeddings go through the same routing as generation: tenant policy (data classification),
zero-cost spend gates, agent pins, circuit breaker, bounded retries and failover. Remote
providers receive redacted text. Internal callers (ingestion, retrieval) have already been
authorized for the tenant/workspace, so this operation takes no identity and writes no ledger
row; callers audit their own action. Texts are never logged or stored here.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.emergency import is_stopped_in_transaction
from app.core.tenancy import tenant_transaction
from app.gateway.contracts import (
    Capability,
    DataClassification,
    ErrorKind,
    FailoverRecord,
    GatewayError,
    GatewayRequest,
    Locality,
    Message,
)
from app.gateway.executor import NO_FAILOVER, GatewayRuntime, circuit_key
from app.gateway.privacy import estimate_input_tokens, redact_text
from app.gateway.resilience import CircuitState, counts_against_circuit, run_with_retries
from app.gateway.router import AgentPin, RoutingPolicy, route
from app.gateway.service import _PROVIDER_COLUMNS, _candidates_from_rows, _read_policy
from app.models import StopCapability

EMBEDDING_AGENT_KEY = "knowledge-embeddings"
MAX_TEXTS_PER_CALL = 64


@dataclass(frozen=True)
class EmbeddingResult:
    vectors: tuple[tuple[float, ...], ...]
    provider_config_id: UUID
    connector_type: str
    model: str
    input_tokens: int


async def embed(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    texts: Sequence[str],
    runtime: GatewayRuntime,
    settings: Settings,
    *,
    data_classification: DataClassification = DataClassification.INTERNAL,
) -> EmbeddingResult:
    """Embed ``texts`` with the best eligible provider. Raises ``GatewayError`` otherwise
    (``policy_blocked`` when no provider is eligible, e.g. none has the capability)."""
    items = [t for t in texts]
    if not items or len(items) > MAX_TEXTS_PER_CALL or any(not t.strip() for t in items):
        raise GatewayError(ErrorKind.INVALID_REQUEST, "invalid_embedding_input")
    longest = max(items, key=len)[:100_000]
    request = GatewayRequest(
        tenant_id=tenant_id,
        workspace_id=workspace_id,
        agent_key=EMBEDDING_AGENT_KEY,
        task_class="embed",
        capabilities=(Capability.EMBEDDINGS,),
        data_classification=data_classification,
        messages=(Message(role="user", content=longest),),
        max_output_tokens=1,
        idempotency_key=f"embed:{uuid4()}",
    )

    async with tenant_transaction(session, tenant_id, workspace_id):
        try:
            stopped = await is_stopped_in_transaction(
                session, tenant_id, StopCapability.AI
            ) or await is_stopped_in_transaction(session, tenant_id, StopCapability.JOBS)
        except Exception:  # unknown state counts as stopped
            stopped = True
        if stopped:
            raise GatewayError(ErrorKind.POLICY_BLOCKED, "emergency_stop")
        policy = await _read_policy(session, tenant_id)
        rows = (
            await session.execute(
                text(
                    f"SELECT {_PROVIDER_COLUMNS} FROM ai_provider_configs "  # noqa: S608
                    "WHERE tenant_id = :t AND enabled ORDER BY id"
                ),
                {"t": tenant_id},
            )
        ).all()
        pin_row = (
            await session.execute(
                text(
                    "SELECT provider_config_id, model FROM ai_agent_routes "
                    "WHERE tenant_id = :t AND agent_key = :a"
                ),
                {"t": tenant_id, "a": EMBEDDING_AGENT_KEY},
            )
        ).one_or_none()
    circuits = {row.id: await runtime.breaker.state(circuit_key(tenant_id, row.id)) for row in rows}
    candidates, targets = _candidates_from_rows(rows, runtime, {}, circuits)
    decision = route(
        request,
        RoutingPolicy(
            zero_cost_mode=policy.zero_cost_mode,
            allowed_classifications=frozenset(policy.allowed_classifications),
            allowance_max_age=timedelta(seconds=settings.ai_allowance_max_age_seconds),
        ),
        candidates,
        input_tokens=estimate_input_tokens(request),
        now=datetime.now(UTC),
        pin=AgentPin(pin_row.provider_config_id, pin_row.model) if pin_row else None,
    )
    if not decision.ranked:
        raise decision.blocked_error()

    explanation = decision.explanation
    last_error: GatewayError | None = None
    attempted = 0
    for scored in decision.ranked:
        if attempted >= runtime.max_failover_providers:
            break
        candidate = scored.candidate
        target = targets[candidate.provider_config_id]
        connector = runtime.registry.get(target.connector_type)
        key = circuit_key(tenant_id, candidate.provider_config_id)
        if not hasattr(connector, "embed") or await runtime.breaker.state(key) is CircuitState.OPEN:
            continue
        attempted += 1
        payload = items
        if candidate.locality is not Locality.LOCAL:
            payload = [redact_text(t, redact_emails=policy.redact_emails)[0] for t in items]

        async def operation(
            connector=connector, target=target, model=candidate.model.id, texts=payload
        ):
            return await connector.embed(target, model, texts)

        try:
            output, _attempts = await run_with_retries(
                operation,
                max_retries=runtime.max_retries,
                base_delay=runtime.base_delay,
                max_delay=runtime.max_delay,
                sleep=runtime.sleep,
                rng=runtime.rng,
            )
        except GatewayError as error:
            last_error = error
            if counts_against_circuit(error.kind):
                await runtime.breaker.record_failure(key)
            explanation.failovers.append(
                FailoverRecord(
                    provider_config_id=candidate.provider_config_id,
                    model=candidate.model.id,
                    error_kind=error.kind,
                    reason=error.message,
                    attempts=error.attempts,
                )
            )
            if error.kind in NO_FAILOVER:
                break
            continue
        await runtime.breaker.record_success(key)
        return EmbeddingResult(
            vectors=output.vectors,
            provider_config_id=candidate.provider_config_id,
            connector_type=candidate.connector_type,
            model=candidate.model.id,
            input_tokens=output.usage.input_tokens,
        )

    kind = last_error.kind if last_error else ErrorKind.UNAVAILABLE
    raise GatewayError(kind, "all_routes_failed", explanation=explanation)
