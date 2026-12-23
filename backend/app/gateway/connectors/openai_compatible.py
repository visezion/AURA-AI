"""OpenAI-compatible chat-completions connector.

Billing is configured per provider record and defaults to `unknown`, which strict
zero-additional-cost mode treats as ineligible. No host is hard-coded.
"""

import json
import time
from collections.abc import AsyncIterator, Sequence
from typing import Any

from app.gateway.connectors.base import (
    ConnectorCall,
    ConnectorOutput,
    EmbedOutput,
    HealthReport,
    HttpConnectorBase,
    ProviderTarget,
    StreamChunk,
    monotonic_ms,
    parse_json,
    parse_vectors,
)
from app.gateway.contracts import (
    AuthMode,
    BillingMode,
    ConnectorManifest,
    DataClassification,
    ErrorKind,
    GatewayError,
    Locality,
    ModelSpec,
    Usage,
)

MANIFEST = ConnectorManifest(
    connector_type="openai_compatible",
    display_name="OpenAI-compatible endpoint",
    auth_modes=(AuthMode.API_KEY, AuthMode.NONE),
    billing_modes_supported=tuple(BillingMode),
    default_billing_mode=BillingMode.UNKNOWN,
    default_locality=Locality.REMOTE,
    locality_configurable=True,
    data_handling_classes=(
        DataClassification.PUBLIC,
        DataClassification.INTERNAL,
        DataClassification.CONFIDENTIAL,
        DataClassification.RESTRICTED,
    ),
    supports_usage_reporting=False,
    supports_streaming=True,
    supports_model_discovery=False,
)


class OpenAICompatibleConnector(HttpConnectorBase):
    manifest = MANIFEST

    def _headers(self, target: ProviderTarget) -> dict[str, str]:
        if not target.credential_ref:
            return {}
        return {"Authorization": f"Bearer {self._broker.resolve(target.credential_ref)}"}

    async def discover_models(self, target: ProviderTarget) -> tuple[ModelSpec, ...]:
        # Context limits are not exposed by the protocol; models must be configured.
        return ()

    async def health(self, target: ProviderTarget) -> HealthReport:
        started = time.perf_counter()
        try:
            await self._request(
                "GET", f"{self._base(target)}/models", headers=self._headers(target), short=True
            )
        except GatewayError as error:
            return HealthReport(False, monotonic_ms(started), error.message)
        return HealthReport(True, monotonic_ms(started), "ok")

    def _body(self, call: ConnectorCall, *, stream: bool) -> dict[str, Any]:
        body: dict[str, Any] = {
            "model": call.model,
            "messages": [{"role": m.role, "content": m.content} for m in call.messages],
            "max_tokens": call.max_output_tokens,
            "temperature": call.temperature,
            "stream": stream,
        }
        if stream:
            body["stream_options"] = {"include_usage": True}
        if call.json_output:
            body["response_format"] = {"type": "json_object"}
        return body

    async def generate(self, target: ProviderTarget, call: ConnectorCall) -> ConnectorOutput:
        response = await self._request(
            "POST",
            f"{self._base(target)}/chat/completions",
            headers=self._headers(target),
            json_body=self._body(call, stream=False),
        )
        payload = parse_json(response)
        try:
            choice = payload["choices"][0]
            text = choice["message"]["content"] or ""
        except (KeyError, IndexError, TypeError) as exc:
            raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response") from exc
        usage_payload = payload.get("usage")
        return ConnectorOutput(
            text=text,
            usage=_usage(usage_payload),
            finish_reason=choice.get("finish_reason"),
            usage_reported=isinstance(usage_payload, dict),
        )

    async def embed(self, target: ProviderTarget, model: str, texts: Sequence[str]) -> EmbedOutput:
        response = await self._request(
            "POST",
            f"{self._base(target)}/embeddings",
            headers=self._headers(target),
            json_body={"model": model, "input": list(texts)},
        )
        payload = parse_json(response)
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, list) or not all(isinstance(d, dict) for d in data):
            raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response")
        ordered = sorted(data, key=lambda d: d.get("index", 0))
        usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else {}
        return EmbedOutput(
            vectors=parse_vectors([d.get("embedding") for d in ordered], len(texts)),
            usage=Usage(input_tokens=int(usage.get("prompt_tokens") or 0)),
        )

    async def stream(
        self, target: ProviderTarget, call: ConnectorCall
    ) -> AsyncIterator[StreamChunk]:
        usage: Usage | None = None
        async for line in self._stream_lines(
            "POST",
            f"{self._base(target)}/chat/completions",
            headers=self._headers(target),
            json_body=self._body(call, stream=True),
        ):
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                break
            try:
                event = json.loads(data)
            except json.JSONDecodeError as exc:
                raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response") from exc
            if isinstance(event.get("usage"), dict):
                usage = _usage(event["usage"])
            for choice in event.get("choices") or []:
                delta = (choice.get("delta") or {}).get("content")
                if delta:
                    yield StreamChunk(text=delta)
        yield StreamChunk(usage=usage, done=True)


def _usage(payload: Any) -> Usage:
    if not isinstance(payload, dict):
        return Usage()
    return Usage(
        input_tokens=int(payload.get("prompt_tokens") or 0),
        output_tokens=int(payload.get("completion_tokens") or 0),
    )
