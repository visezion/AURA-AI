"""Deterministic fake connector for tests and development. Refused in production."""

import hashlib
import json
from collections.abc import AsyncIterator

from app.gateway.connectors.base import (
    ConnectorCall,
    ConnectorOutput,
    HealthReport,
    ProviderTarget,
    StreamChunk,
)
from app.gateway.contracts import (
    AuthMode,
    BillingMode,
    Capability,
    ConnectorManifest,
    DataClassification,
    ErrorKind,
    GatewayError,
    Locality,
    ModelSpec,
    Usage,
)

MANIFEST = ConnectorManifest(
    connector_type="fake",
    display_name="Deterministic fake (dev/test)",
    auth_modes=(AuthMode.NONE,),
    billing_modes_supported=(BillingMode.LOCAL_NO_INCREMENTAL_COST,),
    default_billing_mode=BillingMode.LOCAL_NO_INCREMENTAL_COST,
    default_locality=Locality.LOCAL,
    models=(
        ModelSpec(
            id="fake-echo",
            context_tokens=8192,
            max_output_tokens=2048,
            capabilities=(Capability.TEXT, Capability.STREAMING, Capability.JSON_OUTPUT),
        ),
    ),
    data_handling_classes=tuple(DataClassification),
    supports_usage_reporting=True,
    supports_model_discovery=True,
    requires_base_url=False,
)

_FAILURES = {
    "fake-transient": ErrorKind.TRANSIENT,
    "fake-rate-limited": ErrorKind.RATE_LIMITED,
    "fake-auth": ErrorKind.AUTH,
    "fake-unavailable": ErrorKind.UNAVAILABLE,
    "fake-invalid": ErrorKind.INVALID_REQUEST,
}


class FakeConnector:
    """Model ids `fake-transient`, `fake-rate-limited`, ... always fail with that error kind."""

    manifest = MANIFEST

    def __init__(self) -> None:
        self.calls: list[ConnectorCall] = []

    async def discover_models(self, target: ProviderTarget) -> tuple[ModelSpec, ...]:
        return MANIFEST.models

    async def health(self, target: ProviderTarget) -> HealthReport:
        return HealthReport(True, 0, "fake", MANIFEST.models)

    async def generate(self, target: ProviderTarget, call: ConnectorCall) -> ConnectorOutput:
        self.calls.append(call)
        if call.model in _FAILURES:
            raise GatewayError(_FAILURES[call.model], f"fake_{call.model}", retry_after=None)
        last = next((m.content for m in reversed(call.messages) if m.role == "user"), "")
        digest = hashlib.sha256(last.encode()).hexdigest()[:12]
        text = json.dumps({"echo": digest}) if call.json_output else f"fake:{digest}"
        usage = Usage(
            input_tokens=sum(len(m.content) // 4 + 1 for m in call.messages),
            output_tokens=len(text) // 4 + 1,
        )
        return ConnectorOutput(text=text, usage=usage, finish_reason="stop")

    async def stream(
        self, target: ProviderTarget, call: ConnectorCall
    ) -> AsyncIterator[StreamChunk]:
        output = await self.generate(target, call)
        for index in range(0, len(output.text), 8):
            yield StreamChunk(text=output.text[index : index + 8])
        yield StreamChunk(usage=output.usage, done=True)
