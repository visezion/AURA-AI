"""Deterministic, auditable routing: mandatory gates first, then versioned scoring (ADR-011).

Gate order (first failing gate is recorded and the candidate is dropped):
  agent_pin -> policy -> capability -> spend -> health
Pure functions only: no I/O, no clock reads (callers pass `now`).
"""

from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import Decimal
from uuid import UUID

from app.gateway.contracts import (
    ROUTING_POLICY_VERSION,
    BillingMode,
    CandidateDecision,
    DataClassification,
    ErrorKind,
    GatewayError,
    GatewayRequest,
    LatencyTarget,
    Locality,
    ModelSpec,
    QualityTarget,
    RouteExplanation,
    RouteStage,
)
from app.gateway.resilience import CircuitState

# Weight set ROUTING_POLICY_VERSION. Each set sums to 1.0.
WEIGHTS: dict[QualityTarget, dict[str, float]] = {
    QualityTarget.ECONOMY: {"quality": 0.3, "latency": 0.2, "cost": 0.5},
    QualityTarget.STANDARD: {"quality": 0.5, "latency": 0.3, "cost": 0.2},
    QualityTarget.PREMIUM: {"quality": 0.7, "latency": 0.2, "cost": 0.1},
}
LATENCY_TARGET_MS: dict[LatencyTarget, int] = {
    LatencyTarget.FAST: 1_500,
    LatencyTarget.BALANCED: 5_000,
    LatencyTarget.RELAXED: 20_000,
}
NEUTRAL_SCORE = 0.5


@dataclass(frozen=True)
class RouteCandidate:
    provider_config_id: UUID
    connector_type: str
    billing_mode: BillingMode
    locality: Locality
    provider_classifications: frozenset[DataClassification]
    connector_classifications: frozenset[DataClassification]
    model: ModelSpec
    circuit: CircuitState = CircuitState.CLOSED
    allowance_remaining: Decimal | None = None
    allowance_verified_at: datetime | None = None
    quality: float | None = None  # observed success ratio in [0, 1]; None = no history
    avg_latency_ms: float | None = None


@dataclass(frozen=True)
class RoutingPolicy:
    zero_cost_mode: bool
    allowed_classifications: frozenset[DataClassification]
    allowance_max_age: timedelta = timedelta(hours=1)
    # Applies only when zero_cost_mode is off: estimated paid spend this month is capped.
    monthly_spend_cap_usd: Decimal | None = None
    month_spend_usd: Decimal = Decimal(0)


@dataclass(frozen=True)
class AgentPin:
    """A workspace admin's brain assignment: a primary and ordered fallbacks.

    Every target still passes the policy, capability, spend and health gates; an assignment
    narrows and orders the candidates, it never bypasses a gate.
    """

    provider_config_id: UUID
    model: str | None = None
    fallbacks: tuple[AgentPin, ...] = ()

    def targets(self) -> tuple[AgentPin, ...]:
        return (AgentPin(self.provider_config_id, self.model), *self.fallbacks)

    def rank_of(self, provider_config_id: UUID, model: str) -> int | None:
        for index, target in enumerate(self.targets()):
            if target.provider_config_id == provider_config_id and target.model in (None, model):
                return index
        return None


@dataclass(frozen=True)
class ScoredCandidate:
    candidate: RouteCandidate
    score: float
    components: dict[str, float]


@dataclass(frozen=True)
class RouteDecision:
    ranked: tuple[ScoredCandidate, ...]
    explanation: RouteExplanation

    def blocked_error(self) -> GatewayError:
        return GatewayError(
            ErrorKind.POLICY_BLOCKED, "no_eligible_route", explanation=self.explanation
        )


def _policy_gate(c: RouteCandidate, request: GatewayRequest, policy: RoutingPolicy) -> str | None:
    classification = request.data_classification
    if classification not in policy.allowed_classifications:
        return "classification_not_allowed_by_tenant_policy"
    if classification not in c.provider_classifications:
        return "classification_not_allowed_by_provider_config"
    if classification not in c.connector_classifications:
        return "classification_not_allowed_by_connector"
    if classification is DataClassification.RESTRICTED and c.locality is not Locality.LOCAL:
        return "restricted_data_requires_local_connector"
    return None


def _capability_gate(c: RouteCandidate, request: GatewayRequest, input_tokens: int) -> str | None:
    missing = [cap for cap in request.capabilities if cap not in c.model.capabilities]
    if missing:
        return "missing_capability:" + ",".join(sorted(cap.value for cap in missing))
    if (
        c.model.max_output_tokens is not None
        and request.max_output_tokens > c.model.max_output_tokens
    ):
        return "max_output_tokens_exceeds_model_limit"
    if input_tokens + request.max_output_tokens > c.model.context_tokens:
        return "context_window_exceeded"
    return None


def _spend_cap_gate(
    c: RouteCandidate, policy: RoutingPolicy, input_tokens: int, max_output_tokens: int
) -> str | None:
    cap = policy.monthly_spend_cap_usd
    if cap is None or c.billing_mode is BillingMode.LOCAL_NO_INCREMENTAL_COST:
        return None
    if c.billing_mode is BillingMode.UNKNOWN:
        return "spend_cap_billing_unknown"
    if policy.month_spend_usd >= cap:
        return "monthly_spend_cap_reached"
    if c.billing_mode is BillingMode.PAY_AS_YOU_GO:
        if c.model.input_cost_per_mtok_usd is None or c.model.output_cost_per_mtok_usd is None:
            return "spend_cap_model_price_unknown"
        worst_case = (
            Decimal(input_tokens) * c.model.input_cost_per_mtok_usd
            + Decimal(max_output_tokens) * c.model.output_cost_per_mtok_usd
        ) / Decimal(1_000_000)
        if policy.month_spend_usd + worst_case > cap:
            return "monthly_spend_cap_would_be_exceeded"
    return None


def _spend_gate(c: RouteCandidate, policy: RoutingPolicy, now: datetime) -> str | None:
    if not policy.zero_cost_mode:
        return None
    if c.billing_mode is BillingMode.LOCAL_NO_INCREMENTAL_COST:
        return None
    if c.billing_mode is BillingMode.PREPAID_ALLOWANCE:
        if c.allowance_remaining is None or c.allowance_verified_at is None:
            return "zero_cost_allowance_unverified"
        if now - c.allowance_verified_at > policy.allowance_max_age:
            return "zero_cost_allowance_verification_stale"
        if c.allowance_remaining <= 0:
            return "zero_cost_allowance_exhausted"
        return None
    if c.billing_mode is BillingMode.PAY_AS_YOU_GO:
        return "zero_cost_mode_forbids_pay_as_you_go"
    return "zero_cost_mode_billing_unknown"


def _health_gate(c: RouteCandidate) -> str | None:
    return "circuit_open" if c.circuit is CircuitState.OPEN else None


def estimate_cost_usd(
    model: ModelSpec, billing_mode: BillingMode, input_tokens: int, output_tokens: int
) -> tuple[Decimal | None, bool]:
    """Return (estimate, certain). Local no-cost routes are exactly zero."""
    if billing_mode is BillingMode.LOCAL_NO_INCREMENTAL_COST:
        return Decimal(0), True
    if model.input_cost_per_mtok_usd is None or model.output_cost_per_mtok_usd is None:
        return None, False
    cost = (
        Decimal(input_tokens) * model.input_cost_per_mtok_usd
        + Decimal(output_tokens) * model.output_cost_per_mtok_usd
    ) / Decimal(1_000_000)
    # Prepaid/unknown billing cannot be certified from token prices alone.
    return cost, billing_mode is BillingMode.PAY_AS_YOU_GO


def _score(
    c: RouteCandidate, request: GatewayRequest, input_tokens: int, weights: dict[str, float]
) -> tuple[float, dict[str, float]]:
    quality = NEUTRAL_SCORE if c.quality is None else max(0.0, min(1.0, c.quality))
    if c.avg_latency_ms is None:
        latency = NEUTRAL_SCORE
    else:
        target = LATENCY_TARGET_MS[request.latency_target]
        latency = target / (target + max(0.0, c.avg_latency_ms))
    estimate, _ = estimate_cost_usd(
        c.model, c.billing_mode, input_tokens, request.max_output_tokens
    )
    if c.billing_mode is BillingMode.LOCAL_NO_INCREMENTAL_COST:
        cost = 1.0
    elif estimate is None:
        cost = 0.0
    else:
        cost = 1.0 / (1.0 + float(estimate) * 100.0)
    components = {
        "quality": round(quality, 6),
        "latency": round(latency, 6),
        "cost": round(cost, 6),
    }
    total = sum(weights[name] * value for name, value in components.items())
    return round(total, 6), components


def route(
    request: GatewayRequest,
    policy: RoutingPolicy,
    candidates: list[RouteCandidate],
    *,
    input_tokens: int,
    now: datetime,
    pin: AgentPin | None = None,
) -> RouteDecision:
    weights = WEIGHTS[request.quality_target]
    decisions: list[CandidateDecision] = []
    survivors: list[ScoredCandidate] = []

    for c in candidates:
        base = {
            "provider_config_id": c.provider_config_id,
            "connector_type": c.connector_type,
            "model": c.model.id,
        }
        if pin is not None and pin.rank_of(c.provider_config_id, c.model.id) is None:
            decisions.append(
                CandidateDecision(
                    **base, eligible=False, stage=RouteStage.RESTRICTION, reason="not_pinned"
                )
            )
            continue
        gates = (
            (RouteStage.POLICY, _policy_gate(c, request, policy)),
            (RouteStage.CAPABILITY, _capability_gate(c, request, input_tokens)),
            (
                RouteStage.SPEND,
                _spend_gate(c, policy, now)
                or _spend_cap_gate(c, policy, input_tokens, request.max_output_tokens),
            ),
            (RouteStage.HEALTH, _health_gate(c)),
        )
        failed = next(((stage, reason) for stage, reason in gates if reason), None)
        if failed is not None:
            decisions.append(
                CandidateDecision(**base, eligible=False, stage=failed[0], reason=failed[1])
            )
            continue
        score, components = _score(c, request, input_tokens, weights)
        survivors.append(ScoredCandidate(c, score, components))

    # Deterministic: score desc, then stable identifiers.
    def order(s: ScoredCandidate) -> tuple[int, float, str, str]:
        # An explicit assignment fixes the order (primary, then fallbacks); score breaks ties
        # among the models of one assigned provider. Without one, score decides.
        rank = pin.rank_of(s.candidate.provider_config_id, s.candidate.model.id) if pin else 0
        return (
            rank or 0,
            -s.score,
            str(s.candidate.provider_config_id),
            s.candidate.model.id,
        )

    survivors.sort(key=order)
    for s in survivors:
        decisions.append(
            CandidateDecision(
                provider_config_id=s.candidate.provider_config_id,
                connector_type=s.candidate.connector_type,
                model=s.candidate.model.id,
                eligible=True,
                stage=RouteStage.ELIGIBLE,
                reason="half_open_trial"
                if s.candidate.circuit is CircuitState.HALF_OPEN
                else "eligible",
                score=s.score,
                score_components=s.components,
            )
        )
    top = survivors[0].candidate if survivors else None
    explanation = RouteExplanation(
        policy_version=ROUTING_POLICY_VERSION,
        zero_cost_mode=policy.zero_cost_mode,
        data_classification=request.data_classification,
        pinned_provider_config_id=pin.provider_config_id if pin else None,
        fallback_provider_config_ids=[f.provider_config_id for f in pin.fallbacks] if pin else [],
        candidates=decisions,
        selected_provider_config_id=top.provider_config_id if top else None,
        selected_model=top.model.id if top else None,
        weights=weights,
        idempotency_key=request.idempotency_key,
    )
    return RouteDecision(ranked=tuple(survivors), explanation=explanation)
