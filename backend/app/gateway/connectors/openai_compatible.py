"""OpenAI-compatible chat-completions connector.

Billing is configured per provider record and defaults to `unknown`, which strict
zero-additional-cost mode treats as ineligible. No host is hard-coded.
"""

import json
import re
import time
from collections.abc import AsyncIterator, Sequence
from decimal import Decimal, InvalidOperation
from typing import Any
from urllib.parse import quote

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
    Capability,
    ConnectorManifest,
    DataClassification,
    ErrorKind,
    GatewayError,
    Locality,
    Message,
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
    supports_model_discovery=True,
)


DEFAULT_DISCOVERED_CONTEXT = 8_192
_NON_CHAT = re.compile(
    r"whisper|tts|dall-e|image|moderation|transcribe|realtime|audio|rerank|guard", re.IGNORECASE
)
_API_VERSION = re.compile(r"^[0-9A-Za-z._-]{1,40}$")


class OpenAICompatibleConnector(HttpConnectorBase):
    """Chat/embeddings client for OpenAI and every API that mirrors it.

    Per-provider ``settings`` (see ``catalog.ALLOWED_SETTINGS``) select the auth header
    (``bearer`` default, ``api-key`` for Azure, ``none``), the URL style (``azure_deployments``
    routes to ``/deployments/{model}/...?api-version=``), the token-limit parameter name and
    models that reject a custom temperature.
    """

    manifest = MANIFEST

    def _headers(self, target: ProviderTarget) -> dict[str, str]:
        style = target.extra.get("auth_style", "bearer")
        if style == "none" or not target.credential_ref:
            return {}
        key = self._broker.resolve(target.credential_ref)
        if style == "api-key":
            return {"api-key": key}
        return {"Authorization": f"Bearer {key}"}

    def _azure_query(self, target: ProviderTarget) -> str:
        version = target.extra.get("api_version", "")
        if not _API_VERSION.match(version):
            raise GatewayError(ErrorKind.INVALID_REQUEST, "azure_api_version_required")
        return f"?api-version={version}"

    def _url(self, target: ProviderTarget, path: str, model: str | None = None) -> str:
        base = self._base(target)
        if target.extra.get("url_style") == "azure_deployments":
            query = self._azure_query(target)
            if model is None:
                return f"{base}/{path}{query}"
            return f"{base}/deployments/{quote(model, safe='')}/{path}{query}"
        return f"{base}/{path}"

    async def discover_models(self, target: ProviderTarget) -> tuple[ModelSpec, ...]:
        if target.extra.get("url_style") == "azure_deployments":
            return ()  # Azure lists deployments on the management plane; models are entered.
        response = await self._request(
            "GET", self._url(target, "models"), headers=self._headers(target), short=True
        )
        return parse_model_list(parse_json(response))

    async def health(self, target: ProviderTarget) -> HealthReport:
        started = time.perf_counter()
        try:
            if target.extra.get("health_mode") == "chat_probe":
                probe = ConnectorCall(
                    model=target.extra.get("probe_model", ""),
                    messages=(Message(role="user", content="ping"),),
                    max_output_tokens=1,
                    temperature=0.0,
                )
                if not probe.model:
                    raise GatewayError(ErrorKind.INVALID_REQUEST, "probe_model_required")
                await self._request(
                    "POST",
                    self._url(target, "chat/completions", probe.model),
                    headers=self._headers(target),
                    json_body=self._body(probe, target, stream=False),
                    short=True,
                )
            else:
                await self._request(
                    "GET", self._url(target, "models"), headers=self._headers(target), short=True
                )
        except GatewayError as error:
            return HealthReport(False, monotonic_ms(started), error.message)
        return HealthReport(True, monotonic_ms(started), "ok")

    def _body(self, call: ConnectorCall, target: ProviderTarget, *, stream: bool) -> dict[str, Any]:
        token_param = target.extra.get("max_tokens_param", "max_tokens")
        body: dict[str, Any] = {
            "model": call.model,
            "messages": [{"role": m.role, "content": m.content} for m in call.messages],
            token_param: call.max_output_tokens,
            "stream": stream,
        }
        no_temperature = tuple(
            p.strip() for p in target.extra.get("no_temperature_prefixes", "").split(",") if p
        )
        if not (no_temperature and call.model.startswith(no_temperature)):
            body["temperature"] = call.temperature
        if stream:
            body["stream_options"] = {"include_usage": True}
        if call.json_output:
            body["response_format"] = {"type": "json_object"}
        return body

    async def generate(self, target: ProviderTarget, call: ConnectorCall) -> ConnectorOutput:
        response = await self._request(
            "POST",
            self._url(target, "chat/completions", call.model),
            headers=self._headers(target),
            json_body=self._body(call, target, stream=False),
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
            self._url(target, "embeddings", model),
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
            self._url(target, "chat/completions", call.model),
            headers=self._headers(target),
            json_body=self._body(call, target, stream=True),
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


def parse_model_list(payload: Any) -> tuple[ModelSpec, ...]:
    """Parse ``GET /models`` from OpenAI-style APIs (``{"data": [...]}`` or a bare list).

    Reads limits/prices only when the provider publishes them (OpenRouter, Together);
    otherwise a conservative default context is used and the caller marks limits unknown.
    Non-chat models (speech, image, moderation) are skipped.
    """
    items = payload.get("data") if isinstance(payload, dict) else payload
    if not isinstance(items, list):
        raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response")
    specs: dict[str, ModelSpec] = {}
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get("id"), str):
            continue
        model_id = item["id"].removeprefix("models/")
        if not model_id or len(model_id) > 200 or _NON_CHAT.search(model_id):
            continue
        embedding = "embed" in model_id.lower() or item.get("type") == "embedding"
        context = _positive_int(item.get("context_length")) or DEFAULT_DISCOVERED_CONTEXT
        top = item.get("top_provider") if isinstance(item.get("top_provider"), dict) else {}
        pricing = item.get("pricing") if isinstance(item.get("pricing"), dict) else {}
        input_cost, output_cost = _prices(pricing)
        specs[model_id] = ModelSpec(
            id=model_id,
            context_tokens=context,
            max_output_tokens=_positive_int(top.get("max_completion_tokens")),
            capabilities=(
                (Capability.EMBEDDINGS,)
                if embedding
                else (Capability.TEXT, Capability.STREAMING, Capability.JSON_OUTPUT)
            ),
            input_cost_per_mtok_usd=input_cost,
            output_cost_per_mtok_usd=output_cost,
        )
    return tuple(specs.values())


def _positive_int(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else None


def _prices(pricing: dict[str, Any]) -> tuple[Decimal | None, Decimal | None]:
    """OpenRouter publishes USD per token (strings); Together publishes USD per million."""
    try:
        if "prompt" in pricing and "completion" in pricing:
            pair = (
                Decimal(str(pricing["prompt"])) * 1_000_000,
                Decimal(str(pricing["completion"])) * 1_000_000,
            )
        elif "input" in pricing and "output" in pricing:
            pair = (Decimal(str(pricing["input"])), Decimal(str(pricing["output"])))
        else:
            return None, None
    except (InvalidOperation, ValueError):
        return None, None
    if any(not p.is_finite() or p < 0 for p in pair):  # OpenRouter uses -1 for variable pricing
        return None, None
    return pair
