import json
import random
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core.authorization import ROLE_PERMISSIONS, Permission
from app.gateway.connectors import FakeConnector, ProviderTarget, build_registry
from app.gateway.connectors.base import ConnectorCall
from app.gateway.contracts import (
    BillingMode,
    Capability,
    DataClassification,
    ErrorKind,
    GatewayError,
    GatewayRequest,
    Locality,
    Message,
    ModelSpec,
    QualityTarget,
    RouteStage,
    Usage,
)
from app.gateway.credentials import CredentialBroker, validate_credential_ref
from app.gateway.executor import GatewayRuntime, execute
from app.gateway.netpolicy import BaseUrlError, validate_base_url
from app.gateway.privacy import redact_text
from app.gateway.resilience import (
    CircuitBreaker,
    CircuitState,
    MemoryCircuitStateStore,
    run_with_retries,
)
from app.gateway.router import AgentPin, RouteCandidate, RoutingPolicy, route
from app.main import app
from app.models import MembershipRole

NOW = datetime(2026, 12, 24, tzinfo=UTC)
ALL = frozenset(DataClassification)
LOCAL_ONLY_POLICY = RoutingPolicy(True, frozenset(DataClassification))


def request(**overrides) -> GatewayRequest:
    values = {
        "tenant_id": uuid4(),
        "workspace_id": uuid4(),
        "agent_key": "writer",
        "task_class": "draft",
        "messages": (Message(role="user", content="hello world"),),
        "idempotency_key": "key-1",
    }
    values.update(overrides)
    return GatewayRequest(**values)


def candidate(billing=BillingMode.LOCAL_NO_INCREMENTAL_COST, **overrides) -> RouteCandidate:
    values = {
        "provider_config_id": uuid4(),
        "connector_type": "fake",
        "billing_mode": billing,
        "locality": Locality.LOCAL,
        "provider_classifications": ALL,
        "connector_classifications": ALL,
        "model": ModelSpec(
            id="m", context_tokens=4096, max_output_tokens=2048, capabilities=(Capability.TEXT,)
        ),
    }
    values.update(overrides)
    return RouteCandidate(**values)


def decide(req, candidates, policy=LOCAL_ONLY_POLICY, pin=None):
    return route(req, policy, candidates, input_tokens=10, now=NOW, pin=pin)


def reason(decision, c):
    return next(
        d for d in decision.explanation.candidates if d.provider_config_id == c.provider_config_id
    )


# ---------------------------------------------------------------- router gates


def test_zero_cost_mode_admits_only_local_or_verified_prepaid() -> None:
    local = candidate()
    paygo = candidate(BillingMode.PAY_AS_YOU_GO)
    unknown = candidate(BillingMode.UNKNOWN)
    unverified = candidate(BillingMode.PREPAID_ALLOWANCE, allowance_remaining=Decimal(5))
    stale = candidate(
        BillingMode.PREPAID_ALLOWANCE,
        allowance_remaining=Decimal(5),
        allowance_verified_at=NOW - timedelta(hours=3),
    )
    exhausted = candidate(
        BillingMode.PREPAID_ALLOWANCE,
        allowance_remaining=Decimal(0),
        allowance_verified_at=NOW,
    )
    verified = candidate(
        BillingMode.PREPAID_ALLOWANCE,
        allowance_remaining=Decimal(5),
        allowance_verified_at=NOW - timedelta(minutes=5),
    )
    decision = decide(request(), [local, paygo, unknown, unverified, stale, exhausted, verified])

    eligible = {s.candidate.provider_config_id for s in decision.ranked}
    assert eligible == {local.provider_config_id, verified.provider_config_id}
    for blocked in (paygo, unknown, unverified, stale, exhausted):
        item = reason(decision, blocked)
        assert item.stage is RouteStage.SPEND and not item.eligible


def test_nothing_eligible_blocks_and_never_degrades_to_ineligible_provider() -> None:
    decision = decide(request(), [candidate(BillingMode.PAY_AS_YOU_GO)])

    assert decision.ranked == ()
    error = decision.blocked_error()
    assert error.kind is ErrorKind.POLICY_BLOCKED
    assert error.explanation is not None and error.explanation.selected_provider_config_id is None


def test_non_strict_mode_allows_pay_as_you_go() -> None:
    paygo = candidate(BillingMode.PAY_AS_YOU_GO)
    decision = decide(request(), [paygo], RoutingPolicy(False, ALL))
    assert len(decision.ranked) == 1


def test_restricted_data_only_reaches_local_connectors() -> None:
    remote = candidate(locality=Locality.REMOTE)
    local = candidate()
    decision = decide(request(data_classification=DataClassification.RESTRICTED), [remote, local])

    assert [s.candidate.provider_config_id for s in decision.ranked] == [local.provider_config_id]
    assert reason(decision, remote).reason == "restricted_data_requires_local_connector"


def test_tenant_policy_and_provider_classification_gates_come_first() -> None:
    c = candidate(provider_classifications=frozenset({DataClassification.PUBLIC}))
    narrow_policy = RoutingPolicy(True, frozenset({DataClassification.PUBLIC}))
    decision = decide(request(data_classification=DataClassification.INTERNAL), [c], narrow_policy)
    assert reason(decision, c).stage is RouteStage.POLICY

    decision = decide(request(data_classification=DataClassification.INTERNAL), [c])
    assert reason(decision, c).reason == "classification_not_allowed_by_provider_config"


def test_capability_and_context_fit() -> None:
    c = candidate()
    assert (
        reason(decide(request(capabilities=(Capability.JSON_OUTPUT,)), [c]), c).stage
        is RouteStage.CAPABILITY
    )
    small = candidate(model=ModelSpec(id="m", context_tokens=4096))
    big = request(max_output_tokens=4090)
    assert reason(decide(big, [small]), small).reason == "context_window_exceeded"
    over = request(max_output_tokens=4000)
    over_candidate = candidate(
        model=ModelSpec(id="m", context_tokens=100_000, max_output_tokens=1000)
    )
    assert reason(decide(over, [over_candidate]), over_candidate).reason == (
        "max_output_tokens_exceeds_model_limit"
    )


def test_open_circuit_is_ineligible_and_half_open_is_a_trial() -> None:
    opened = candidate(circuit=CircuitState.OPEN)
    trial = candidate(circuit=CircuitState.HALF_OPEN)
    decision = decide(request(), [opened, trial])
    assert reason(decision, opened).stage is RouteStage.HEALTH
    assert reason(decision, trial).reason == "half_open_trial"


def test_agent_pin_restricts_candidates_but_cannot_bypass_gates() -> None:
    a, b = candidate(), candidate(BillingMode.PAY_AS_YOU_GO)
    decision = decide(request(), [a, b], pin=AgentPin(b.provider_config_id))
    assert decision.ranked == ()
    assert reason(decision, a).stage is RouteStage.RESTRICTION
    assert reason(decision, b).stage is RouteStage.SPEND


def test_scoring_is_deterministic_and_uses_versioned_weights() -> None:
    fast = candidate(quality=0.9, avg_latency_ms=200)
    slow = candidate(quality=0.9, avg_latency_ms=9000)
    flaky = candidate(quality=0.2, avg_latency_ms=200)
    first = decide(request(), [slow, flaky, fast])
    second = decide(request(), [flaky, fast, slow])

    order = [s.candidate.provider_config_id for s in first.ranked]
    assert order[0] == fast.provider_config_id
    assert order == [s.candidate.provider_config_id for s in second.ranked]
    assert abs(sum(first.explanation.weights.values()) - 1.0) < 1e-9
    premium = decide(request(quality_target=QualityTarget.PREMIUM), [fast])
    assert premium.explanation.weights["quality"] == 0.7
    assert first.explanation.policy_version == "2026.12-v1"


# ---------------------------------------------------------------- privacy / credentials / network


def test_redaction_masks_secrets_and_optionally_emails() -> None:
    text = (
        "key sk-abcdefghijklmnop1234 and Authorization: Bearer abcdefgh12345678 "
        "password=hunter2hunter contact bob@example.com"
    )
    redacted, counts = redact_text(text)
    assert "sk-abcdefghijklmnop1234" not in redacted
    assert "hunter2hunter" not in redacted
    assert "abcdefgh12345678" not in redacted
    assert "bob@example.com" in redacted
    assert counts["api_key"] == 1 and counts["bearer_token"] == 1
    assert "bob@example.com" not in redact_text(text, redact_emails=True)[0]


def test_credential_broker_resolves_only_allowed_env_namespace() -> None:
    broker = CredentialBroker(environ={"AURA_AI_KEY_X": "secret", "AURA_DATABASE_URL": "db"})
    assert broker.resolve("env:AURA_AI_KEY_X") == "secret"
    for bad in ("env:AURA_DATABASE_URL", "file:/etc/passwd", "env:aura_ai_key_x", None):
        with pytest.raises(GatewayError) as error:
            broker.resolve(bad)
        assert error.value.kind is ErrorKind.AUTH
        assert "secret" not in error.value.message
    with pytest.raises(ValueError):
        validate_credential_ref("env:PATH", ("AURA_AI_KEY_",))


def test_base_url_guard() -> None:
    assert validate_base_url(
        "http://localhost:11434/", allow_private_hosts=True, production=True
    ) == ("http://localhost:11434")
    with pytest.raises(BaseUrlError):
        validate_base_url("http://localhost:11434", allow_private_hosts=False, production=False)
    with pytest.raises(BaseUrlError):
        validate_base_url("http://169.254.169.254", allow_private_hosts=True, production=False)
    with pytest.raises(BaseUrlError):
        validate_base_url("http://user:pw@example.test", allow_private_hosts=True, production=False)
    with pytest.raises(BaseUrlError):
        validate_base_url("http://api.example.test", allow_private_hosts=True, production=True)


def test_base_url_guard_internal_hosts_allow_list() -> None:
    kwargs = {"allow_private_hosts": True, "production": True, "internal_hosts": ["ollama"]}
    assert validate_base_url("http://ollama:11434/", **kwargs) == "http://ollama:11434"
    # Only the exact configured name is exempt; other names and metadata addresses stay blocked.
    with pytest.raises(BaseUrlError):
        validate_base_url("http://ollama.evil.test:11434", **kwargs)
    with pytest.raises(BaseUrlError):
        validate_base_url("http://metadata:80", **kwargs)
    with pytest.raises(BaseUrlError):
        validate_base_url("http://169.254.169.254", **kwargs)
    # Internal names are private hosts: a deployment that forbids private hosts still rejects them.
    with pytest.raises(BaseUrlError):
        validate_base_url("http://ollama:11434", **{**kwargs, "allow_private_hosts": False})


# ---------------------------------------------------------------- resilience


async def test_retries_only_transient_and_rate_limited_with_backoff() -> None:
    sleeps: list[float] = []

    async def sleep(seconds: float) -> None:
        sleeps.append(seconds)

    calls = 0

    async def flaky() -> str:
        nonlocal calls
        calls += 1
        if calls < 3:
            raise GatewayError(ErrorKind.RATE_LIMITED, retry_after=2.0)
        return "ok"

    value, attempts = await run_with_retries(
        flaky,
        max_retries=3,
        sleep=sleep,
        rng=random.Random(1),  # noqa: S311
    )
    assert (value, attempts) == ("ok", 3)
    assert len(sleeps) == 2 and all(delay >= 2.0 for delay in sleeps)

    async def auth() -> str:
        raise GatewayError(ErrorKind.AUTH)

    sleeps.clear()
    with pytest.raises(GatewayError) as error:
        await run_with_retries(auth, max_retries=3, sleep=sleep)
    assert error.value.attempts == 1 and sleeps == []


async def test_retry_is_bounded_and_long_retry_after_fails_over() -> None:
    async def always() -> str:
        raise GatewayError(ErrorKind.TRANSIENT)

    async def no_sleep(_: float) -> None:
        return None

    with pytest.raises(GatewayError) as error:
        await run_with_retries(always, max_retries=2, sleep=no_sleep)
    assert error.value.attempts == 3

    async def limited() -> str:
        raise GatewayError(ErrorKind.RATE_LIMITED, retry_after=600)

    with pytest.raises(GatewayError) as error:
        await run_with_retries(limited, max_retries=2, max_delay=8, sleep=no_sleep)
    assert error.value.attempts == 1


async def test_circuit_breaker_opens_half_opens_and_closes() -> None:
    clock = [1000.0]
    store = MemoryCircuitStateStore(lambda: clock[0])
    breaker = CircuitBreaker(store, failure_threshold=2, open_seconds=30, clock=lambda: clock[0])
    assert await breaker.state("k") is CircuitState.CLOSED
    await breaker.record_failure("k")
    assert await breaker.state("k") is CircuitState.CLOSED
    await breaker.record_failure("k")
    assert await breaker.state("k") is CircuitState.OPEN
    clock[0] += 31
    assert await breaker.state("k") is CircuitState.HALF_OPEN
    await breaker.record_failure("k")
    assert await breaker.state("k") is CircuitState.OPEN
    clock[0] += 31
    await breaker.record_success("k")
    assert await breaker.state("k") is CircuitState.CLOSED


# ---------------------------------------------------------------- connectors (MockTransport)


def registry_for(handler):
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    broker = CredentialBroker(environ={"AURA_AI_KEY_T": "super-secret"})
    return build_registry(client, broker), client


def target(connector_type, **overrides) -> ProviderTarget:
    values = {
        "id": uuid4(),
        "connector_type": connector_type,
        "base_url": "http://provider.test",
        "credential_ref": None,
        "billing_mode": BillingMode.LOCAL_NO_INCREMENTAL_COST,
        "locality": Locality.LOCAL,
    }
    values.update(overrides)
    return ProviderTarget(**values)


def call(**overrides) -> ConnectorCall:
    values = {
        "model": "llama",
        "messages": (Message(role="user", content="hi"),),
        "max_output_tokens": 64,
        "temperature": 0.1,
    }
    values.update(overrides)
    return ConnectorCall(**values)


async def test_ollama_discovery_chat_json_mode_usage_and_health() -> None:
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        if req.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "llama3:8b"}]})
        if req.url.path == "/api/show":
            return httpx.Response(200, json={"model_info": {"llama.context_length": 8192}})
        body = json.loads(req.content)
        assert body["stream"] is False and body["format"] == "json"
        assert body["options"]["num_predict"] == 64
        return httpx.Response(
            200,
            json={
                "message": {"role": "assistant", "content": '{"a": 1}'},
                "prompt_eval_count": 11,
                "eval_count": 7,
                "done_reason": "stop",
            },
        )

    registry, client = registry_for(handler)
    connector = registry.get("ollama")
    models = await connector.discover_models(target("ollama"))
    output = await connector.generate(target("ollama"), call(json_output=True))
    report = await connector.health(target("ollama"))
    await client.aclose()

    assert [m.id for m in models] == ["llama3:8b"]
    assert models[0].context_tokens == 8192  # read from /api/show, not the 4096 fallback
    assert output.usage == Usage(input_tokens=11, output_tokens=7)
    assert report.healthy and report.models
    assert all(r.url.host == "provider.test" for r in seen)


async def test_ollama_discovery_caps_large_windows_and_falls_back_when_unknown() -> None:
    shows: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/api/tags":
            names = ["qwen2.5:3b", "tiny:1b", "mystery:7b", "nomic-embed-text:latest"]
            return httpx.Response(200, json={"models": [{"name": n} for n in names]})
        assert req.url.path == "/api/show"
        name = json.loads(req.content)["model"]
        shows.append(name)
        if name == "qwen2.5:3b":
            return httpx.Response(200, json={"model_info": {"qwen2.context_length": 32768}})
        if name == "tiny:1b":
            return httpx.Response(200, json={"model_info": {"llama.context_length": 2048}})
        return httpx.Response(404, json={"error": "not found"})

    registry, client = registry_for(handler)
    models = await registry.get("ollama").discover_models(target("ollama"))
    await client.aclose()

    windows = {m.id: m.context_tokens for m in models}
    assert windows["qwen2.5:3b"] == 16_384  # capped: num_ctx is allocated up front
    assert windows["tiny:1b"] == 2048  # a smaller real window is never overstated
    assert windows["mystery:7b"] == 4096  # unknown: conservative default
    assert "nomic-embed-text:latest" not in shows  # embedding models need no lookup


async def test_ollama_streaming_ndjson_and_unreachable_health() -> None:
    lines = [
        {"message": {"content": "he"}, "done": False},
        {"message": {"content": "llo"}, "done": False},
        {"message": {"content": ""}, "done": True, "prompt_eval_count": 3, "eval_count": 2},
    ]

    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content="\n".join(json.dumps(x) for x in lines))

    registry, client = registry_for(handler)
    chunks = [c async for c in registry.get("ollama").stream(target("ollama"), call())]
    await client.aclose()
    assert "".join(c.text for c in chunks) == "hello"
    assert chunks[-1].done and chunks[-1].usage == Usage(input_tokens=3, output_tokens=2)

    def down(req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")

    registry, client = registry_for(down)
    report = await registry.get("ollama").health(target("ollama"))
    await client.aclose()
    assert report.healthy is False


@pytest.mark.parametrize(
    ("status", "headers", "kind"),
    [
        (429, {"Retry-After": "7"}, ErrorKind.RATE_LIMITED),
        (401, {}, ErrorKind.AUTH),
        (402, {}, ErrorKind.QUOTA),
        (400, {}, ErrorKind.INVALID_REQUEST),
        (500, {}, ErrorKind.TRANSIENT),
        (503, {}, ErrorKind.UNAVAILABLE),
    ],
)
async def test_http_errors_map_to_normalized_taxonomy(status, headers, kind) -> None:
    registry, client = registry_for(
        lambda req: httpx.Response(status, headers=headers, text="body")
    )
    with pytest.raises(GatewayError) as error:
        await registry.get("ollama").generate(target("ollama"), call())
    await client.aclose()
    assert error.value.kind is kind
    assert "body" not in error.value.message
    if kind is ErrorKind.RATE_LIMITED:
        assert error.value.retry_after == 7


async def test_openai_compatible_chat_sends_bearer_and_never_leaks_it() -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        assert req.url.path == "/v1/chat/completions"
        assert req.headers["authorization"] == "Bearer super-secret"
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "hi"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 4, "completion_tokens": 2},
            },
        )

    registry, client = registry_for(handler)
    tgt = target(
        "openai_compatible",
        base_url="http://provider.test/v1",
        credential_ref="env:AURA_AI_KEY_T",
        billing_mode=BillingMode.UNKNOWN,
        locality=Locality.REMOTE,
    )
    output = await registry.get("openai_compatible").generate(tgt, call())
    await client.aclose()
    assert output.text == "hi" and output.usage.total_tokens == 6
    assert registry.get("openai_compatible").manifest.default_billing_mode is BillingMode.UNKNOWN


async def test_anthropic_messages_use_configured_model_and_system_split() -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content)
        assert req.url.path == "/v1/messages"
        assert req.headers["x-api-key"] == "super-secret"
        assert body["model"] == "configured-model" and body["system"] == "be brief"
        assert all(m["role"] != "system" for m in body["messages"])
        return httpx.Response(
            200,
            json={
                "content": [{"type": "text", "text": "ok"}],
                "usage": {"input_tokens": 5, "output_tokens": 1},
                "stop_reason": "end_turn",
            },
        )

    registry, client = registry_for(handler)
    tgt = target(
        "anthropic",
        credential_ref="env:AURA_AI_KEY_T",
        billing_mode=BillingMode.PAY_AS_YOU_GO,
        locality=Locality.REMOTE,
    )
    output = await registry.get("anthropic").generate(
        tgt,
        call(
            model="configured-model",
            messages=(
                Message(role="system", content="be brief"),
                Message(role="user", content="x"),
            ),
        ),
    )
    await client.aclose()
    assert output.text == "ok" and output.usage == Usage(input_tokens=5, output_tokens=1)


# ---------------------------------------------------------------- executor failover


def runtime_with_fake() -> tuple[GatewayRuntime, FakeConnector]:
    registry = build_registry(httpx.AsyncClient(), CredentialBroker(environ={}), include_fake=True)
    fake = registry.get("fake")
    assert isinstance(fake, FakeConnector)

    async def no_sleep(_: float) -> None:
        return None

    breaker = CircuitBreaker(MemoryCircuitStateStore(), failure_threshold=2, open_seconds=30)
    return GatewayRuntime(registry=registry, breaker=breaker, max_retries=1, sleep=no_sleep), fake


def fake_candidate(model_id: str, **overrides) -> RouteCandidate:
    return candidate(
        model=ModelSpec(
            id=model_id,
            context_tokens=4096,
            capabilities=(Capability.TEXT, Capability.JSON_OUTPUT),
        ),
        **overrides,
    )


async def test_failover_keeps_idempotency_key_and_records_reasons() -> None:
    runtime, fake = runtime_with_fake()
    bad = fake_candidate("fake-transient", quality=1.0)
    good = fake_candidate("fake-echo", quality=0.1)
    req = request(idempotency_key="stable-key")
    decision = decide(req, [bad, good])
    assert decision.ranked[0].candidate.provider_config_id == bad.provider_config_id
    targets = {c.provider_config_id: target("fake") for c in (bad, good)}

    result = await execute(req, decision, targets, runtime, request_id=uuid4(), redact_emails=False)

    assert result.model == "fake-echo" and result.text.startswith("fake:")
    assert result.cost_estimate_usd == Decimal(0) and result.cost_certain
    [failover] = result.route.failovers
    assert failover.error_kind is ErrorKind.TRANSIENT and failover.attempts == 2
    assert result.route.idempotency_key == "stable-key"
    assert result.output_trust == "untrusted"
    assert fake.calls  # connector was reached


async def test_invalid_request_does_not_fail_over_and_all_failures_raise() -> None:
    runtime, _ = runtime_with_fake()
    invalid = fake_candidate("fake-invalid", quality=1.0)
    good = fake_candidate("fake-echo", quality=0.0)
    req = request()
    decision = decide(req, [invalid, good])
    targets = {c.provider_config_id: target("fake") for c in (invalid, good)}
    with pytest.raises(GatewayError) as error:
        await execute(req, decision, targets, runtime, request_id=uuid4(), redact_emails=False)
    assert error.value.kind is ErrorKind.INVALID_REQUEST

    only_bad = fake_candidate("fake-unavailable")
    decision = decide(req, [only_bad])
    with pytest.raises(GatewayError) as error:
        await execute(
            req,
            decision,
            {only_bad.provider_config_id: target("fake")},
            runtime,
            request_id=uuid4(),
            redact_emails=False,
        )
    assert error.value.kind is ErrorKind.UNAVAILABLE
    assert error.value.explanation.selected_provider_config_id is None


async def test_remote_calls_are_redacted_but_local_calls_are_not() -> None:
    runtime, fake = runtime_with_fake()
    secret = "sk-abcdefghijklmnop1234"  # noqa: S105
    req = request(messages=(Message(role="user", content=f"use {secret}"),))
    remote = fake_candidate("fake-echo", locality=Locality.REMOTE)
    decision = decide(req, [remote], RoutingPolicy(True, ALL))
    # Treat the remote candidate as zero-cost for this redaction test.
    result = await execute(
        req,
        decision,
        {remote.provider_config_id: target("fake", locality=Locality.REMOTE)},
        runtime,
        request_id=uuid4(),
        redact_emails=False,
    )
    assert secret not in fake.calls[-1].messages[0].content
    assert result.route.redactions["api_key"] == 1

    local = fake_candidate("fake-echo")
    decision = decide(req, [local])
    await execute(
        req,
        decision,
        {local.provider_config_id: target("fake")},
        runtime,
        request_id=uuid4(),
        redact_emails=False,
    )
    assert secret in fake.calls[-1].messages[0].content


async def test_open_circuit_at_execution_skips_provider() -> None:
    runtime, _ = runtime_with_fake()
    req = request()
    a, b = fake_candidate("fake-echo", quality=1.0), fake_candidate("fake-echo", quality=0.1)
    decision = decide(req, [a, b])
    from app.gateway.executor import circuit_key

    for _ in range(2):
        await runtime.breaker.record_failure(circuit_key(req.tenant_id, a.provider_config_id))
    result = await execute(
        req,
        decision,
        {c.provider_config_id: target("fake") for c in (a, b)},
        runtime,
        request_id=uuid4(),
        redact_emails=False,
    )
    assert result.provider_config_id == b.provider_config_id
    assert result.route.failovers[0].reason == "circuit_open_at_execution"


# ---------------------------------------------------------------- schema / API surface


def test_ai_manage_is_limited_to_owner_and_admin() -> None:
    assert Permission.AI_MANAGE in ROLE_PERMISSIONS[MembershipRole.OWNER]
    assert Permission.AI_MANAGE in ROLE_PERMISSIONS[MembershipRole.ADMIN]
    assert Permission.AI_MANAGE not in ROLE_PERMISSIONS[MembershipRole.OPERATOR]
    assert Permission.AI_MANAGE not in ROLE_PERMISSIONS[MembershipRole.VIEWER]


def test_ai_gateway_migration_forces_rls_on_every_table_and_ledger_has_no_delete() -> None:
    migration = (
        Path(__file__).parents[1] / "alembic" / "versions" / "20261224_0009_ai_gateway.py"
    ).read_text(encoding="utf-8")
    assert 'revision: str = "20261224_0009"' in migration
    assert 'down_revision: str | None = "20261224_0008"' in migration
    assert migration.count("FORCE ROW LEVEL SECURITY") == 1
    assert "for table in TABLES:\n        _enable_rls(table)" in migration
    for table in ("ai_provider_configs", "ai_policy", "ai_agent_routes", "ai_requests"):
        assert f'"{table}"' in migration
    assert "GRANT SELECT, INSERT, UPDATE ON ai_requests TO aura_runtime" in migration
    assert "prompt_text" not in migration and "response_text" not in migration


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("get", "/ai/providers"),
        ("post", "/ai/providers"),
        ("get", "/ai-policy"),
        ("put", "/ai-policy"),
        ("get", "/ai/connectors"),
        ("get", "/ai/agent-routes"),
    ],
)
def test_admin_routes_require_authentication(method: str, path: str) -> None:
    with TestClient(app) as client:
        response = getattr(client, method)(
            f"/api/v1/tenants/{uuid4()}{path}", headers={"Idempotency-Key": "k"}
        )
    assert response.status_code in {401, 422}


def test_generate_requires_authentication() -> None:
    with TestClient(app) as client:
        response = client.post(
            f"/api/v1/tenants/{uuid4()}/workspaces/{uuid4()}/ai/generate",
            headers={"Idempotency-Key": "k"},
            json={
                "agent_key": "writer",
                "task_class": "draft",
                "messages": [{"role": "user", "content": "hi"}],
            },
        )
    assert response.status_code == 401


async def test_ollama_receives_the_validated_context_window() -> None:
    """Ollama truncates prompts to its own default window unless ``num_ctx`` is sent."""
    bodies: list[dict] = []

    def handler(req: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(req.content))
        return httpx.Response(
            200, json={"message": {"role": "assistant", "content": "ok"}, "eval_count": 1}
        )

    registry, client = registry_for(handler)
    connector = registry.get("ollama")
    await connector.generate(target("ollama"), call(context_tokens=8192))
    await connector.generate(target("ollama"), call())
    await client.aclose()
    assert bodies[0]["options"]["num_ctx"] == 8192
    assert "num_ctx" not in bodies[1]["options"]


def test_saas_credential_refs_are_confined_to_the_tenant_namespace() -> None:
    """A tenant must not reference a shared platform key and aim it at its own base_url."""
    from app.core.config import DeploymentModel, Settings
    from app.gateway.service import (
        GatewayServiceError,
        ProviderInput,
        _validate_provider,
        tenant_credential_prefix,
    )

    manifest = (
        build_registry(httpx.AsyncClient(), CredentialBroker()).get("openai_compatible").manifest
    )
    tenant, other = uuid4(), uuid4()

    def payload(ref: str) -> ProviderInput:
        return ProviderInput(
            display_name="x",
            base_url="https://api.example.com/v1",
            credential_ref=ref,
        )

    saas = Settings(deployment_model=DeploymentModel.CLOUD_SAAS)
    own = f"env:{tenant_credential_prefix(tenant)}OPENAI"
    for denied in ("env:AURA_AI_KEY_PLATFORM", f"env:{tenant_credential_prefix(other)}OPENAI"):
        with pytest.raises(GatewayServiceError) as err:
            _validate_provider(manifest, payload(denied), saas, tenant)
        assert err.value.code == "invalid_credential_ref"
    assert _validate_provider(manifest, payload(own), saas, tenant).credential_ref == own
    shared = Settings(deployment_model=DeploymentModel.SELF_HOSTED)
    assert _validate_provider(manifest, payload("env:AURA_AI_KEY_X"), shared, tenant)


async def test_ollama_receives_the_json_schema_for_constrained_decoding() -> None:
    bodies: list[dict] = []

    def handler(req: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"message": {"role": "assistant", "content": "{}"}})

    registry, client = registry_for(handler)
    connector = registry.get("ollama")
    schema = {"type": "object", "properties": {"items": {"type": "array"}}, "required": ["items"]}
    await connector.generate(target("ollama"), call(json_output=True, json_schema=schema))
    await connector.generate(target("ollama"), call(json_output=True))
    await client.aclose()
    assert bodies[0]["format"] == schema
    assert bodies[1]["format"] == "json"
