"""Anthropic Messages API connector (API-key route only; pay-as-you-go by default).

Model IDs and limits are never hard-coded: they come from the provider record. Claude
subscription (plan/OAuth) access is NOT implemented or claimed (ADR-013).
"""

import json
import time
from collections.abc import AsyncIterator
from typing import Any

from app.gateway.connectors.base import (
    ConnectorCall,
    ConnectorOutput,
    HealthReport,
    HttpConnectorBase,
    ProviderTarget,
    StreamChunk,
    monotonic_ms,
    parse_json,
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

# API protocol version header (not a model identifier). Overridable per provider via
# `extra["anthropic_version"]`.
DEFAULT_API_VERSION = "2023-06-01"
DEFAULT_DISCOVERED_CONTEXT = 8_192

MANIFEST = ConnectorManifest(
    connector_type="anthropic",
    display_name="Anthropic Messages API",
    auth_modes=(AuthMode.API_KEY,),
    billing_modes_supported=(
        BillingMode.PAY_AS_YOU_GO,
        BillingMode.PREPAID_ALLOWANCE,
        BillingMode.UNKNOWN,
    ),
    default_billing_mode=BillingMode.PAY_AS_YOU_GO,
    default_locality=Locality.REMOTE,
    data_handling_classes=(
        DataClassification.PUBLIC,
        DataClassification.INTERNAL,
        DataClassification.CONFIDENTIAL,
    ),
    supports_usage_reporting=True,
    supports_streaming=True,
    supports_model_discovery=True,
    requires_credential=True,
)


class AnthropicConnector(HttpConnectorBase):
    manifest = MANIFEST

    def _headers(self, target: ProviderTarget) -> dict[str, str]:
        return {
            "x-api-key": self._broker.resolve(target.credential_ref),
            "anthropic-version": target.extra.get("anthropic_version", DEFAULT_API_VERSION),
            "content-type": "application/json",
        }

    async def discover_models(self, target: ProviderTarget) -> tuple[ModelSpec, ...]:
        """List model ids (``GET /v1/models``); the API publishes no limits, so a conservative
        default context is returned and the catalog/operator supplies real limits."""
        response = await self._request(
            "GET",
            f"{self._base(target)}/v1/models?limit=100",
            headers=self._headers(target),
            short=True,
        )
        payload = parse_json(response)
        items = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(items, list):
            raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response")
        return tuple(
            ModelSpec(
                id=item["id"],
                context_tokens=DEFAULT_DISCOVERED_CONTEXT,
                capabilities=(Capability.TEXT, Capability.STREAMING, Capability.JSON_OUTPUT),
            )
            for item in items
            if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"]
        )

    async def health(self, target: ProviderTarget) -> HealthReport:
        started = time.perf_counter()
        try:
            await self._request(
                "GET", f"{self._base(target)}/v1/models", headers=self._headers(target), short=True
            )
        except GatewayError as error:
            return HealthReport(False, monotonic_ms(started), error.message)
        return HealthReport(True, monotonic_ms(started), "ok")

    def _body(self, call: ConnectorCall, *, stream: bool) -> dict[str, Any]:
        system = [m.content for m in call.messages if m.role == "system"]
        if call.json_output:
            system.append("Respond with a single valid JSON value and no other text.")
        body: dict[str, Any] = {
            "model": call.model,
            "max_tokens": call.max_output_tokens,
            "temperature": min(call.temperature, 1.0),
            "messages": [
                {"role": m.role, "content": m.content} for m in call.messages if m.role != "system"
            ],
            "stream": stream,
        }
        if system:
            body["system"] = "\n\n".join(system)
        return body

    async def generate(self, target: ProviderTarget, call: ConnectorCall) -> ConnectorOutput:
        response = await self._request(
            "POST",
            f"{self._base(target)}/v1/messages",
            headers=self._headers(target),
            json_body=self._body(call, stream=False),
        )
        payload = parse_json(response)
        try:
            text = "".join(
                block.get("text", "") for block in payload["content"] if block.get("type") == "text"
            )
        except (KeyError, TypeError, AttributeError) as exc:
            raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response") from exc
        usage_payload = payload.get("usage")
        return ConnectorOutput(
            text=text,
            usage=_usage(usage_payload),
            finish_reason=payload.get("stop_reason"),
            usage_reported=isinstance(usage_payload, dict),
        )

    async def stream(
        self, target: ProviderTarget, call: ConnectorCall
    ) -> AsyncIterator[StreamChunk]:
        input_tokens = output_tokens = 0
        async for line in self._stream_lines(
            "POST",
            f"{self._base(target)}/v1/messages",
            headers=self._headers(target),
            json_body=self._body(call, stream=True),
        ):
            if not line.startswith("data:"):
                continue
            try:
                event = json.loads(line[5:].strip())
            except json.JSONDecodeError as exc:
                raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response") from exc
            kind = event.get("type")
            if kind == "message_start":
                input_tokens = int(
                    ((event.get("message") or {}).get("usage") or {}).get("input_tokens", 0)
                )
            elif kind == "content_block_delta":
                text = (event.get("delta") or {}).get("text")
                if text:
                    yield StreamChunk(text=text)
            elif kind == "message_delta":
                output_tokens = int((event.get("usage") or {}).get("output_tokens", output_tokens))
            elif kind == "error":
                raise GatewayError(ErrorKind.TRANSIENT, "provider_stream_error")
        yield StreamChunk(
            usage=Usage(input_tokens=input_tokens, output_tokens=output_tokens), done=True
        )


def _usage(payload: Any) -> Usage:
    if not isinstance(payload, dict):
        return Usage()
    return Usage(
        input_tokens=int(payload.get("input_tokens") or 0),
        output_tokens=int(payload.get("output_tokens") or 0),
    )
