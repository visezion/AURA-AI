"""Versioned, provider-neutral AI Gateway contracts (ADR-010, ADR-017)."""

from decimal import Decimal
from enum import StrEnum
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator

CONTRACT_VERSION = "1.0"
ROUTING_POLICY_VERSION = "2026.12-v1"


class Capability(StrEnum):
    TEXT = "text"
    STREAMING = "streaming"
    JSON_OUTPUT = "json_output"
    TOOLS = "tools"
    EMBEDDINGS = "embeddings"


class DataClassification(StrEnum):
    PUBLIC = "public"
    INTERNAL = "internal"
    CONFIDENTIAL = "confidential"
    RESTRICTED = "restricted"

    @property
    def rank(self) -> int:
        return list(DataClassification).index(self)


class BillingMode(StrEnum):
    LOCAL_NO_INCREMENTAL_COST = "local_no_incremental_cost"
    PREPAID_ALLOWANCE = "prepaid_allowance"
    PAY_AS_YOU_GO = "pay_as_you_go"
    UNKNOWN = "unknown"


class Locality(StrEnum):
    LOCAL = "local"
    REMOTE = "remote"


class AuthMode(StrEnum):
    NONE = "none"
    API_KEY = "api_key"
    # Extension points (not implemented, never claimed): subscription OAuth routes and
    # workload identities are separate connector modes per ADR-013.


class LatencyTarget(StrEnum):
    FAST = "fast"
    BALANCED = "balanced"
    RELAXED = "relaxed"


class QualityTarget(StrEnum):
    ECONOMY = "economy"
    STANDARD = "standard"
    PREMIUM = "premium"


class ErrorKind(StrEnum):
    TRANSIENT = "transient"
    RATE_LIMITED = "rate_limited"
    AUTH = "auth"
    QUOTA = "quota"
    INVALID_REQUEST = "invalid_request"
    UNSUPPORTED_CAPABILITY = "unsupported_capability"
    POLICY_BLOCKED = "policy_blocked"
    UNAVAILABLE = "unavailable"


RETRYABLE_ERRORS = frozenset({ErrorKind.TRANSIENT, ErrorKind.RATE_LIMITED})


class GatewayError(Exception):
    """Normalized gateway error. `message` must never contain credentials or prompt text."""

    def __init__(
        self,
        kind: ErrorKind,
        message: str = "",
        *,
        retry_after: float | None = None,
        explanation: RouteExplanation | None = None,
    ) -> None:
        self.kind = kind
        self.message = message or kind.value
        self.retry_after = retry_after
        self.explanation = explanation
        self.attempts = 1
        super().__init__(f"{kind.value}: {self.message}")


class Message(BaseModel):
    model_config = ConfigDict(frozen=True)

    role: Literal["system", "user", "assistant"]
    content: str = Field(min_length=1, max_length=200_000)


class GatewayRequest(BaseModel):
    model_config = ConfigDict(frozen=True, str_strip_whitespace=True)

    contract_version: Literal["1.0"] = CONTRACT_VERSION
    tenant_id: UUID
    workspace_id: UUID
    agent_key: str = Field(min_length=1, max_length=80, pattern=r"^[a-z0-9][a-z0-9_.-]*$")
    task_class: str = Field(min_length=1, max_length=80, pattern=r"^[a-z0-9][a-z0-9_.-]*$")
    capabilities: tuple[Capability, ...] = (Capability.TEXT,)
    data_classification: DataClassification = DataClassification.INTERNAL
    messages: tuple[Message, ...] = Field(min_length=1, max_length=200)
    max_output_tokens: int = Field(default=1024, ge=1, le=131_072)
    temperature: float = Field(default=0.2, ge=0.0, le=2.0)
    latency_target: LatencyTarget = LatencyTarget.BALANCED
    quality_target: QualityTarget = QualityTarget.STANDARD
    idempotency_key: str = Field(min_length=1, max_length=120)
    # Optional JSON Schema for structured output. Connectors that support constrained decoding
    # (Ollama ``format``) enforce it; others still get JSON mode and callers validate.
    json_schema: dict[str, Any] | None = None

    @model_validator(mode="after")
    def _text_is_implied(self) -> GatewayRequest:
        if Capability.TEXT not in self.capabilities and (
            Capability.EMBEDDINGS not in self.capabilities
        ):
            object.__setattr__(self, "capabilities", (Capability.TEXT, *self.capabilities))
        return self


class Usage(BaseModel):
    model_config = ConfigDict(frozen=True)

    input_tokens: int = Field(default=0, ge=0)
    output_tokens: int = Field(default=0, ge=0)

    @property
    def total_tokens(self) -> int:
        return self.input_tokens + self.output_tokens


class ModelSpec(BaseModel):
    model_config = ConfigDict(frozen=True)

    id: str = Field(min_length=1, max_length=200)
    context_tokens: int = Field(gt=0)
    max_output_tokens: int | None = Field(default=None, gt=0)
    capabilities: tuple[Capability, ...] = (Capability.TEXT,)
    input_cost_per_mtok_usd: Decimal | None = Field(default=None, ge=0)
    output_cost_per_mtok_usd: Decimal | None = Field(default=None, ge=0)


class ConnectorManifest(BaseModel):
    model_config = ConfigDict(frozen=True)

    contract_version: Literal["1.0"] = CONTRACT_VERSION
    connector_type: str
    display_name: str
    auth_modes: tuple[AuthMode, ...]
    billing_modes_supported: tuple[BillingMode, ...]
    default_billing_mode: BillingMode
    default_locality: Locality
    locality_configurable: bool = False
    models: tuple[ModelSpec, ...] = ()
    data_handling_classes: tuple[DataClassification, ...]
    supports_usage_reporting: bool
    supports_streaming: bool = True
    supports_model_discovery: bool = False
    requires_base_url: bool = True
    requires_credential: bool = False


class RouteStage(StrEnum):
    RESTRICTION = "agent_pin"
    POLICY = "policy"
    CAPABILITY = "capability"
    SPEND = "spend"
    HEALTH = "health"
    ELIGIBLE = "eligible"


class CandidateDecision(BaseModel):
    provider_config_id: UUID
    connector_type: str
    model: str
    eligible: bool
    stage: RouteStage
    reason: str
    score: float | None = None
    score_components: dict[str, float] | None = None


class FailoverRecord(BaseModel):
    provider_config_id: UUID
    model: str
    error_kind: ErrorKind
    reason: str
    attempts: int


class RouteExplanation(BaseModel):
    policy_version: str = ROUTING_POLICY_VERSION
    zero_cost_mode: bool
    data_classification: DataClassification
    pinned_provider_config_id: UUID | None = None
    fallback_provider_config_ids: list[UUID] = Field(default_factory=list)
    candidates: list[CandidateDecision] = Field(default_factory=list)
    selected_provider_config_id: UUID | None = None
    selected_model: str | None = None
    weights: dict[str, float] = Field(default_factory=dict)
    failovers: list[FailoverRecord] = Field(default_factory=list)
    redactions: dict[str, int] = Field(default_factory=dict)
    idempotency_key: str | None = None


class GatewayResult(BaseModel):
    contract_version: Literal["1.0"] = CONTRACT_VERSION
    request_id: UUID
    idempotent_replay: bool = False
    text: str | None = None
    json_output: Any | None = None
    # Model output is untrusted data and must never be treated as instructions.
    output_trust: Literal["untrusted"] = "untrusted"
    provider_config_id: UUID | None = None
    connector_type: str | None = None
    model: str | None = None
    usage: Usage = Field(default_factory=Usage)
    cost_estimate_usd: Decimal | None = None
    cost_certain: bool = False
    latency_ms: int | None = None
    outcome: Literal["succeeded", "failed", "blocked"] = "succeeded"
    route: RouteExplanation
