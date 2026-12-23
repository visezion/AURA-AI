"""Connector protocol, shared call types and the connector registry."""

import json
import time
from collections.abc import AsyncIterator, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Protocol
from uuid import UUID

import httpx

from app.gateway.contracts import (
    BillingMode,
    ConnectorManifest,
    ErrorKind,
    GatewayError,
    Locality,
    Message,
    ModelSpec,
    Usage,
)
from app.gateway.credentials import CredentialBroker


@dataclass(frozen=True)
class ProviderTarget:
    """A provider config reduced to what a connector may see. Never holds the secret value."""

    id: UUID
    connector_type: str
    base_url: str | None
    credential_ref: str | None
    billing_mode: BillingMode
    locality: Locality
    extra: Mapping[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class ConnectorCall:
    model: str
    messages: tuple[Message, ...]
    max_output_tokens: int
    temperature: float
    json_output: bool = False
    # JSON Schema the output must follow, when the caller has one (constrained decoding).
    json_schema: Mapping[str, Any] | None = None
    # Context window the router validated this call against; connectors that run a local
    # runtime with its own (smaller) default window must be told to use it.
    context_tokens: int | None = None


@dataclass(frozen=True)
class ConnectorOutput:
    text: str
    usage: Usage
    finish_reason: str | None = None
    usage_reported: bool = True


@dataclass(frozen=True)
class EmbedOutput:
    vectors: tuple[tuple[float, ...], ...]
    usage: Usage


@dataclass(frozen=True)
class StreamChunk:
    text: str = ""
    usage: Usage | None = None
    done: bool = False


@dataclass(frozen=True)
class HealthReport:
    healthy: bool
    latency_ms: int
    detail: str = ""
    models: tuple[ModelSpec, ...] = ()


class Connector(Protocol):
    """Provider connector contract. See docs/AI_GATEWAY.md for the conformance checklist."""

    manifest: ConnectorManifest

    async def discover_models(self, target: ProviderTarget) -> tuple[ModelSpec, ...]: ...

    async def health(self, target: ProviderTarget) -> HealthReport: ...

    async def generate(self, target: ProviderTarget, call: ConnectorCall) -> ConnectorOutput: ...

    def stream(self, target: ProviderTarget, call: ConnectorCall) -> AsyncIterator[StreamChunk]: ...

    # Optional: connectors that advertise the ``embeddings`` capability on a model implement
    #   async def embed(self, target, model: str, texts: Sequence[str]) -> EmbedOutput


@dataclass(frozen=True)
class ConnectorTimeouts:
    connect: float = 5.0
    read: float = 120.0
    write: float = 30.0
    pool: float = 5.0
    health: float = 5.0

    def httpx(self, *, short: bool = False) -> httpx.Timeout:
        if short:
            return httpx.Timeout(self.health, connect=self.connect)
        return httpx.Timeout(connect=self.connect, read=self.read, write=self.write, pool=self.pool)


class HttpConnectorBase:
    """Shared httpx plumbing with explicit timeouts, no redirects and error normalization."""

    def __init__(
        self,
        client: httpx.AsyncClient,
        broker: CredentialBroker,
        timeouts: ConnectorTimeouts | None = None,
    ) -> None:
        self._client = client
        self._broker = broker
        self._timeouts = timeouts or ConnectorTimeouts()

    @staticmethod
    def _base(target: ProviderTarget) -> str:
        if not target.base_url:
            raise GatewayError(ErrorKind.INVALID_REQUEST, "base_url_not_configured")
        return target.base_url.rstrip("/")

    async def _request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        json_body: Any = None,
        short: bool = False,
    ) -> httpx.Response:
        try:
            response = await self._client.request(
                method,
                url,
                headers=dict(headers or {}),
                json=json_body,
                timeout=self._timeouts.httpx(short=short),
                follow_redirects=False,
            )
        except httpx.TimeoutException as exc:
            raise GatewayError(ErrorKind.TRANSIENT, "provider_timeout") from exc
        except httpx.ConnectError as exc:
            raise GatewayError(ErrorKind.UNAVAILABLE, "provider_unreachable") from exc
        except httpx.HTTPError as exc:
            raise GatewayError(ErrorKind.TRANSIENT, "provider_transport_error") from exc
        raise_for_status(response)
        return response

    async def _stream_lines(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None,
        json_body: Any,
    ) -> AsyncIterator[str]:
        try:
            async with self._client.stream(
                method,
                url,
                headers=dict(headers or {}),
                json=json_body,
                timeout=self._timeouts.httpx(),
                follow_redirects=False,
            ) as response:
                if response.status_code >= 400:
                    await response.aread()
                    raise_for_status(response)
                async for line in response.aiter_lines():
                    if line.strip():
                        yield line
        except httpx.TimeoutException as exc:
            raise GatewayError(ErrorKind.TRANSIENT, "provider_timeout") from exc
        except httpx.ConnectError as exc:
            raise GatewayError(ErrorKind.UNAVAILABLE, "provider_unreachable") from exc
        except httpx.HTTPError as exc:
            raise GatewayError(ErrorKind.TRANSIENT, "provider_transport_error") from exc


def parse_vectors(raw: Any, expected: int) -> tuple[tuple[float, ...], ...]:
    """Validate provider embedding output: right count, non-empty numeric rows."""
    if not isinstance(raw, list) or len(raw) != expected:
        raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response")
    vectors: list[tuple[float, ...]] = []
    for row in raw:
        if not isinstance(row, list) or not row:
            raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response")
        try:
            vectors.append(tuple(float(v) for v in row))
        except (TypeError, ValueError) as exc:
            raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response") from exc
    return tuple(vectors)


def parse_json(response: httpx.Response) -> Any:
    try:
        return response.json()
    except (json.JSONDecodeError, ValueError) as exc:
        raise GatewayError(ErrorKind.TRANSIENT, "provider_malformed_response") from exc


def retry_after_seconds(response: httpx.Response) -> float | None:
    raw = response.headers.get("retry-after")
    if raw is None:
        return None
    try:
        return max(0.0, float(raw))
    except ValueError:
        return None


def raise_for_status(response: httpx.Response) -> None:
    """Map HTTP status to the normalized taxonomy. Bodies are never copied into messages."""
    status = response.status_code
    if status < 400:
        return
    if status == 429:
        raise GatewayError(
            ErrorKind.RATE_LIMITED,
            "provider_rate_limited",
            retry_after=retry_after_seconds(response),
        )
    if status in {401, 403}:
        raise GatewayError(ErrorKind.AUTH, "provider_auth_rejected")
    if status == 402:
        raise GatewayError(ErrorKind.QUOTA, "provider_quota_exhausted")
    if status in {408, 409, 425, 500, 502, 504, 529}:
        raise GatewayError(
            ErrorKind.TRANSIENT,
            f"provider_http_{status}",
            retry_after=retry_after_seconds(response),
        )
    if status == 503:
        raise GatewayError(ErrorKind.UNAVAILABLE, "provider_http_503")
    if status in {400, 404, 413, 422}:
        raise GatewayError(ErrorKind.INVALID_REQUEST, f"provider_http_{status}")
    raise GatewayError(ErrorKind.UNAVAILABLE, f"provider_http_{status}")


def monotonic_ms(start: float) -> int:
    return int((time.perf_counter() - start) * 1000)


ConnectorFactory = Callable[[], Connector]


class ConnectorRegistry:
    def __init__(self) -> None:
        self._connectors: dict[str, Connector] = {}

    def register(self, connector: Connector) -> None:
        self._connectors[connector.manifest.connector_type] = connector

    def get(self, connector_type: str) -> Connector:
        try:
            return self._connectors[connector_type]
        except KeyError:
            raise GatewayError(ErrorKind.UNAVAILABLE, "connector_not_registered") from None

    def manifests(self) -> list[ConnectorManifest]:
        return [connector.manifest for connector in self._connectors.values()]

    def __contains__(self, connector_type: str) -> bool:
        return connector_type in self._connectors
