"""Executes a routed request: redaction, bounded retries, circuit accounting and failover."""

import asyncio
import json
import random
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from uuid import UUID

from app.gateway.connectors.base import (
    ConnectorCall,
    ConnectorOutput,
    ConnectorRegistry,
    ProviderTarget,
)
from app.gateway.contracts import (
    Capability,
    ErrorKind,
    FailoverRecord,
    GatewayError,
    GatewayRequest,
    GatewayResult,
    Locality,
)
from app.gateway.privacy import redact_messages
from app.gateway.resilience import (
    CircuitBreaker,
    CircuitState,
    counts_against_circuit,
    run_with_retries,
)
from app.gateway.router import RouteDecision, estimate_cost_usd

NO_FAILOVER = frozenset({ErrorKind.INVALID_REQUEST, ErrorKind.UNSUPPORTED_CAPABILITY})


@dataclass
class GatewayRuntime:
    registry: ConnectorRegistry
    breaker: CircuitBreaker
    max_retries: int = 2
    base_delay: float = 0.5
    max_delay: float = 8.0
    max_failover_providers: int = 3
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep
    rng: random.Random = field(default_factory=random.Random)


def circuit_key(tenant_id: UUID, provider_config_id: UUID) -> str:
    return f"aura:ai:circuit:{tenant_id}:{provider_config_id}"


async def execute(
    request: GatewayRequest,
    decision: RouteDecision,
    targets: dict[UUID, ProviderTarget],
    runtime: GatewayRuntime,
    *,
    request_id: UUID,
    redact_emails: bool,
) -> GatewayResult:
    """Try ranked candidates in order. The idempotency key is carried unchanged on failover."""
    explanation = decision.explanation
    last_error: GatewayError | None = None
    attempted = 0

    for scored in decision.ranked:
        if attempted >= runtime.max_failover_providers:
            break
        candidate = scored.candidate
        target = targets[candidate.provider_config_id]
        key = circuit_key(request.tenant_id, candidate.provider_config_id)
        if await runtime.breaker.state(key) is CircuitState.OPEN:
            explanation.failovers.append(
                FailoverRecord(
                    provider_config_id=candidate.provider_config_id,
                    model=candidate.model.id,
                    error_kind=ErrorKind.UNAVAILABLE,
                    reason="circuit_open_at_execution",
                    attempts=0,
                )
            )
            continue
        attempted += 1

        messages = request.messages
        if candidate.locality is not Locality.LOCAL:
            messages, counts = redact_messages(messages, redact_emails=redact_emails)
            for label, number in counts.items():
                explanation.redactions[label] = explanation.redactions.get(label, 0) + number
        call = ConnectorCall(
            model=candidate.model.id,
            messages=messages,
            max_output_tokens=request.max_output_tokens,
            temperature=request.temperature,
            json_output=Capability.JSON_OUTPUT in request.capabilities,
            json_schema=request.json_schema,
            context_tokens=candidate.model.context_tokens,
        )
        connector = runtime.registry.get(target.connector_type)

        async def operation(
            connector=connector, target=target, call=call
        ) -> tuple[ConnectorOutput, object | None]:
            output = await connector.generate(target, call)
            parsed = None
            if call.json_output:
                try:
                    parsed = json.loads(output.text)
                except json.JSONDecodeError as exc:
                    raise GatewayError(ErrorKind.TRANSIENT, "invalid_json_output") from exc
            return output, parsed

        started = time.perf_counter()
        try:
            (output, parsed), _attempts = await run_with_retries(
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

        latency_ms = int((time.perf_counter() - started) * 1000)
        await runtime.breaker.record_success(key)
        explanation.selected_provider_config_id = candidate.provider_config_id
        explanation.selected_model = candidate.model.id
        cost, certain = estimate_cost_usd(
            candidate.model,
            candidate.billing_mode,
            output.usage.input_tokens,
            output.usage.output_tokens,
        )
        # Missing provider usage evidence makes any non-local cost uncertain.
        certain = certain and output.usage_reported
        return GatewayResult(
            request_id=request_id,
            text=output.text,
            json_output=parsed,
            provider_config_id=candidate.provider_config_id,
            connector_type=candidate.connector_type,
            model=candidate.model.id,
            usage=output.usage,
            cost_estimate_usd=cost,
            cost_certain=certain,
            latency_ms=latency_ms,
            route=explanation,
        )

    kind = last_error.kind if last_error else ErrorKind.UNAVAILABLE
    explanation.selected_provider_config_id = None
    explanation.selected_model = None
    raise GatewayError(kind, "all_routes_failed", explanation=explanation)
