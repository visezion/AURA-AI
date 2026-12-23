"""Live Ollama conformance test. Skipped unless AURA_TEST_OLLAMA_URL is set."""

import os
from uuid import uuid4

import httpx
import pytest

from app.gateway.connectors import ConnectorCall, ProviderTarget
from app.gateway.connectors.ollama import OllamaConnector
from app.gateway.contracts import BillingMode, Locality, Message
from app.gateway.credentials import CredentialBroker

OLLAMA_URL = os.getenv("AURA_TEST_OLLAMA_URL")
OLLAMA_MODEL = os.getenv("AURA_TEST_OLLAMA_MODEL")

pytestmark = pytest.mark.skipif(not OLLAMA_URL, reason="AURA_TEST_OLLAMA_URL is not configured")


@pytest.mark.asyncio
async def test_live_ollama_health_discovery_and_chat() -> None:
    target = ProviderTarget(
        id=uuid4(),
        connector_type="ollama",
        base_url=OLLAMA_URL,
        credential_ref=None,
        billing_mode=BillingMode.LOCAL_NO_INCREMENTAL_COST,
        locality=Locality.LOCAL,
    )
    async with httpx.AsyncClient() as client:
        connector = OllamaConnector(client, CredentialBroker())
        report = await connector.health(target)
        assert report.healthy
        model = OLLAMA_MODEL or (report.models[0].id if report.models else None)
        if model is None:
            pytest.skip("Ollama has no installed models")
        output = await connector.generate(
            target,
            ConnectorCall(
                model=model,
                messages=(Message(role="user", content="Reply with the single word: ok"),),
                max_output_tokens=16,
                temperature=0.0,
            ),
        )
    assert output.text
    assert output.usage.output_tokens > 0
