"""Bundled local brain: configuration gating and failure handling (no database)."""

import httpx
import pytest

from app.core.config import DeploymentModel, Settings
from app.gateway.bundled import bundled_base_url, discover_bundled_models, provision_awaiting
from app.gateway.connectors import build_registry
from app.gateway.credentials import CredentialBroker
from app.gateway.executor import GatewayRuntime
from app.gateway.resilience import CircuitBreaker, MemoryCircuitStateStore


def _settings(**overrides: object) -> Settings:
    base: dict[str, object] = {
        "environment": "development",
        "deployment_model": DeploymentModel.SELF_HOSTED,
        "ai_internal_hosts": ["ollama"],
        "ai_bundled_local_brain_url": "http://ollama:11434",
    }
    return Settings(_env_file=None, **{**base, **overrides})  # type: ignore[arg-type]


def _runtime(handler: httpx.MockTransport) -> GatewayRuntime:
    client = httpx.AsyncClient(transport=handler)
    return GatewayRuntime(
        registry=build_registry(client, CredentialBroker(environ={}), include_fake=False),
        breaker=CircuitBreaker(MemoryCircuitStateStore()),
        max_retries=0,
    )


def test_unset_url_disables_the_feature() -> None:
    assert bundled_base_url(_settings(ai_bundled_local_brain_url=None)) is None


def test_cloud_saas_never_provisions_even_with_private_hosts_forced_on() -> None:
    settings = _settings(
        deployment_model=DeploymentModel.CLOUD_SAAS, ai_allow_private_provider_hosts=True
    )
    assert bundled_base_url(settings) is None


def test_host_must_be_an_allowed_internal_host() -> None:
    # Production only allows plain HTTP to the listed single-label service names.
    assert bundled_base_url(_settings(environment="production")) == "http://ollama:11434"
    assert bundled_base_url(_settings(environment="production", ai_internal_hosts=[])) is None


@pytest.mark.asyncio
async def test_discovery_reads_models_and_context_windows() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "qwen2.5:3b"}]})
        return httpx.Response(200, json={"model_info": {"qwen2.context_length": 32768}})

    found = await discover_bundled_models(_settings(), _runtime(httpx.MockTransport(handler)))
    assert found is not None
    base_url, models = found
    assert base_url == "http://ollama:11434"
    assert [(m.id, m.context_tokens) for m in models] == [("qwen2.5:3b", 16_384)]


@pytest.mark.asyncio
async def test_unreachable_runtime_returns_none_and_never_raises() -> None:
    def down(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    runtime = _runtime(httpx.MockTransport(down))
    assert await discover_bundled_models(_settings(), runtime) is None
    counts = await provision_awaiting(None, _settings(), runtime)  # type: ignore[arg-type]
    assert dict(counts) == {"unavailable": 1}


@pytest.mark.asyncio
async def test_empty_model_list_returns_none() -> None:
    def empty(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"models": []})

    assert await discover_bundled_models(_settings(), _runtime(httpx.MockTransport(empty))) is None


@pytest.mark.asyncio
async def test_disabled_setting_does_nothing() -> None:
    def boom(request: httpx.Request) -> httpx.Response:
        raise AssertionError("must not call the runtime when disabled")

    runtime = _runtime(httpx.MockTransport(boom))
    settings = _settings(ai_bundled_local_brain_url=None)
    counts = await provision_awaiting(None, settings, runtime)  # type: ignore[arg-type]
    assert dict(counts) == {"disabled": 1}


@pytest.mark.asyncio
async def test_enqueue_is_best_effort_and_off_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    from uuid import uuid4

    from app.core.lifecycle import _enqueue_bundled_brain
    from app.worker.celery_app import celery_app

    sent: list[str] = []
    monkeypatch.setattr(celery_app, "send_task", lambda name, **_: sent.append(name))
    await _enqueue_bundled_brain(_settings(ai_bundled_local_brain_url=None), uuid4())
    assert sent == []
    await _enqueue_bundled_brain(_settings(), uuid4())
    assert sent == ["aura.provision_bundled_brain"]

    def broker_down(*_: object, **__: object) -> None:
        raise ConnectionError("broker unavailable")

    monkeypatch.setattr(celery_app, "send_task", broker_down)
    await _enqueue_bundled_brain(_settings(), uuid4())  # never raises into org creation
