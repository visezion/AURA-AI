"""Connector registry construction."""

import httpx

from app.gateway.connectors.anthropic import AnthropicConnector
from app.gateway.connectors.base import (
    Connector,
    ConnectorCall,
    ConnectorOutput,
    ConnectorRegistry,
    ConnectorTimeouts,
    HealthReport,
    ProviderTarget,
    StreamChunk,
)
from app.gateway.connectors.fake import FakeConnector
from app.gateway.connectors.ollama import OllamaConnector
from app.gateway.connectors.openai_compatible import OpenAICompatibleConnector
from app.gateway.credentials import CredentialBroker


def build_registry(
    client: httpx.AsyncClient,
    broker: CredentialBroker,
    timeouts: ConnectorTimeouts | None = None,
    *,
    include_fake: bool = True,
) -> ConnectorRegistry:
    registry = ConnectorRegistry()
    registry.register(OllamaConnector(client, broker, timeouts))
    registry.register(OpenAICompatibleConnector(client, broker, timeouts))
    registry.register(AnthropicConnector(client, broker, timeouts))
    if include_fake:
        registry.register(FakeConnector())
    return registry


__all__ = [
    "Connector",
    "ConnectorCall",
    "ConnectorOutput",
    "ConnectorRegistry",
    "ConnectorTimeouts",
    "FakeConnector",
    "HealthReport",
    "ProviderTarget",
    "StreamChunk",
    "build_registry",
]
