"""Ollama connector: local, no incremental cost. Host comes from the provider record."""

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
    Capability,
    ConnectorManifest,
    DataClassification,
    ErrorKind,
    GatewayError,
    Locality,
    ModelSpec,
    Usage,
)

# /api/tags carries no context size; discovery asks /api/show per model and falls back to this
# conservative default when the runtime does not say. Operators may edit the model list.
DEFAULT_CONTEXT_TOKENS = 4096
# The router passes the window as num_ctx, which Ollama allocates up front (KV cache), so a
# model's advertised maximum (often 32K-128K) is capped to keep memory bounded on small hosts.
MAX_DISCOVERED_CONTEXT_TOKENS = 16_384
# Bounds the extra /api/show calls one discovery makes.
MAX_SHOW_LOOKUPS = 20

MANIFEST = ConnectorManifest(
    connector_type="ollama",
    display_name="Ollama (local)",
    auth_modes=(AuthMode.NONE,),
    billing_modes_supported=(BillingMode.LOCAL_NO_INCREMENTAL_COST,),
    default_billing_mode=BillingMode.LOCAL_NO_INCREMENTAL_COST,
    default_locality=Locality.LOCAL,
    data_handling_classes=tuple(DataClassification),
    supports_usage_reporting=True,
    supports_streaming=True,
    supports_model_discovery=True,
    requires_credential=False,
)


class OllamaConnector(HttpConnectorBase):
    manifest = MANIFEST

    async def discover_models(self, target: ProviderTarget) -> tuple[ModelSpec, ...]:
        response = await self._request("GET", f"{self._base(target)}/api/tags", short=True)
        payload = parse_json(response)
        names = [m.get("name") for m in payload.get("models", []) if isinstance(m, dict)]
        specs = []
        lookups = 0
        for name in names:
            if not isinstance(name, str) or not name:
                continue
            capabilities = _capabilities_for(name)
            context = DEFAULT_CONTEXT_TOKENS
            if Capability.TEXT in capabilities and lookups < MAX_SHOW_LOOKUPS:
                lookups += 1
                context = await self._context_tokens(target, name)
            specs.append(ModelSpec(id=name, context_tokens=context, capabilities=capabilities))
        return tuple(specs)

    async def _context_tokens(self, target: ProviderTarget, name: str) -> int:
        """The model's own context length from /api/show, capped; the default when unknown."""
        try:
            response = await self._request(
                "POST", f"{self._base(target)}/api/show", json_body={"model": name}, short=True
            )
            info = parse_json(response).get("model_info")
        except (GatewayError, AttributeError):
            return DEFAULT_CONTEXT_TOKENS
        if not isinstance(info, dict):
            return DEFAULT_CONTEXT_TOKENS
        lengths = [
            v
            for k, v in info.items()
            if isinstance(k, str) and k.endswith(".context_length") and isinstance(v, int)
        ]
        if not lengths or lengths[0] <= 0:
            return DEFAULT_CONTEXT_TOKENS
        return min(lengths[0], MAX_DISCOVERED_CONTEXT_TOKENS)

    async def health(self, target: ProviderTarget) -> HealthReport:
        started = time.perf_counter()
        try:
            models = await self.discover_models(target)
        except GatewayError as error:
            return HealthReport(False, monotonic_ms(started), error.message)
        return HealthReport(True, monotonic_ms(started), f"{len(models)} models", models)

    def _body(self, call: ConnectorCall, *, stream: bool) -> dict[str, Any]:
        body: dict[str, Any] = {
            "model": call.model,
            "messages": [{"role": m.role, "content": m.content} for m in call.messages],
            "stream": stream,
            "options": {
                "temperature": call.temperature,
                "num_predict": call.max_output_tokens,
            },
        }
        if call.context_tokens:
            # Ollama silently truncates prompts beyond its own default window (often 2048),
            # which would drop the system prompt; use the window the router validated.
            body["options"]["num_ctx"] = call.context_tokens
        if call.json_output:
            # Ollama constrains decoding to a JSON Schema when one is given (small local models
            # otherwise drift from the requested shape, e.g. hoisting nested keys).
            body["format"] = dict(call.json_schema) if call.json_schema else "json"
        return body

    async def generate(self, target: ProviderTarget, call: ConnectorCall) -> ConnectorOutput:
        response = await self._request(
            "POST", f"{self._base(target)}/api/chat", json_body=self._body(call, stream=False)
        )
        payload = parse_json(response)
        message = payload.get("message") if isinstance(payload, dict) else None
        if not isinstance(message, dict) or not isinstance(message.get("content"), str):
            raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response")
        return ConnectorOutput(
            text=message["content"],
            usage=_usage(payload),
            finish_reason=payload.get("done_reason"),
            usage_reported="eval_count" in payload,
        )

    async def embed(self, target: ProviderTarget, model: str, texts: Sequence[str]) -> EmbedOutput:
        response = await self._request(
            "POST",
            f"{self._base(target)}/api/embed",
            json_body={"model": model, "input": list(texts)},
        )
        payload = parse_json(response)
        raw = payload.get("embeddings") if isinstance(payload, dict) else None
        return EmbedOutput(
            vectors=parse_vectors(raw, len(texts)),
            usage=Usage(input_tokens=int((payload or {}).get("prompt_eval_count") or 0)),
        )

    async def stream(
        self, target: ProviderTarget, call: ConnectorCall
    ) -> AsyncIterator[StreamChunk]:
        url = f"{self._base(target)}/api/chat"
        async for line in self._stream_lines(
            "POST", url, headers=None, json_body=self._body(call, stream=True)
        ):
            try:
                event = json.loads(line)
            except json.JSONDecodeError as exc:
                raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response") from exc
            if event.get("error"):
                raise GatewayError(ErrorKind.TRANSIENT, "provider_stream_error")
            content = (event.get("message") or {}).get("content", "")
            if event.get("done"):
                yield StreamChunk(text=content, usage=_usage(event), done=True)
                return
            if content:
                yield StreamChunk(text=content)


EMBEDDING_MODEL_HINTS = ("embed", "bge-", "minilm", "e5-", "gte-")


def _capabilities_for(name: str) -> tuple[Capability, ...]:
    """Embedding models cannot chat; keep them out of text routing."""
    if any(hint in name.lower() for hint in EMBEDDING_MODEL_HINTS):
        return (Capability.EMBEDDINGS,)
    return (Capability.TEXT, Capability.STREAMING, Capability.JSON_OUTPUT)


def _usage(payload: dict[str, Any]) -> Usage:
    return Usage(
        input_tokens=int(payload.get("prompt_eval_count") or 0),
        output_tokens=int(payload.get("eval_count") or 0),
    )
