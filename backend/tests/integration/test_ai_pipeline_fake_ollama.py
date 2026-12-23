"""The full AI pipeline against an in-process server that speaks Ollama's wire protocol.

Needs only the live PostgreSQL test database (no model). It proves request/response shapes for
/api/tags, /api/chat (JSON and NDJSON streaming), /api/generate and /api/embed, the
prompt-injection boundary around retrieved knowledge, metering, audit and tenant isolation.
Whether a real model writes good copy is proven by test_ai_pipeline_live.py.
"""

from collections.abc import AsyncIterator
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio
from ai_pipeline_support import ADMIN_DATABASE_URL, APP_DATABASE_URL, Endpoint, run_pipeline
from ollama_fake_server import FakeOllama

from app.gateway.connectors import ConnectorCall, ProviderTarget
from app.gateway.connectors.ollama import OllamaConnector
from app.gateway.contracts import BillingMode, GatewayError, Locality, Message
from app.gateway.credentials import CredentialBroker


@pytest_asyncio.fixture
async def fake() -> AsyncIterator[FakeOllama]:
    server = FakeOllama()
    await server.start()
    yield server
    await server.stop()


def _target(fake: FakeOllama) -> ProviderTarget:
    return ProviderTarget(
        id=uuid4(), connector_type="ollama", base_url=fake.base_url, credential_ref=None,
        billing_mode=BillingMode.LOCAL_NO_INCREMENTAL_COST, locality=Locality.LOCAL,
    )  # fmt: skip


@pytest.mark.asyncio
async def test_ollama_connector_speaks_every_endpoint(fake: FakeOllama) -> None:
    target = _target(fake)
    async with httpx.AsyncClient() as client:
        connector = OllamaConnector(client, CredentialBroker(environ={}))
        report = await connector.health(target)
        assert report.healthy and {m.id for m in report.models} == {
            fake.chat_model, fake.embed_model,
        }  # fmt: skip
        call = ConnectorCall(
            model=fake.chat_model, messages=(Message(role="user", content="hello there"),),
            max_output_tokens=32, temperature=0.0, json_output=False, context_tokens=4096,
        )  # fmt: skip
        output = await connector.generate(target, call)
        assert output.text == "ok" and output.usage.output_tokens > 0 and output.usage_reported
        chunks = [chunk async for chunk in connector.stream(target, call)]
        assert chunks[-1].done and chunks[-1].usage is not None and chunks[-1].usage.output_tokens
        assert "".join(c.text for c in chunks).strip() == "ok"
        embedded = await connector.embed(target, fake.embed_model, ["a", "b"])
        assert len(embedded.vectors) == 2 and len(embedded.vectors[0]) == 768
        # An embedding model cannot chat: the provider's 400 surfaces as a GatewayError.
        with pytest.raises(GatewayError):
            await connector.generate(
                target, ConnectorCall(**{**call.__dict__, "model": fake.embed_model})
            )
    chat = [r for r in fake.requests if r.path == "/api/chat"]
    assert chat[0].body["options"]["num_ctx"] == 4096 and chat[0].body["stream"] is False
    assert chat[1].body["stream"] is True


@pytest.mark.skipif(
    not (ADMIN_DATABASE_URL and APP_DATABASE_URL), reason="live PostgreSQL URLs not configured"
)
@pytest.mark.asyncio
async def test_full_pipeline_against_ollama_wire_protocol(
    fake: FakeOllama, monkeypatch: pytest.MonkeyPatch
) -> None:
    await run_pipeline(
        Endpoint(
            url=fake.base_url, chat_model=fake.chat_model, embed_model=fake.embed_model, fake=fake
        ),
        monkeypatch,
    )
    paths = {r.path for r in fake.requests}
    assert {"/api/chat", "/api/embed"} <= paths
