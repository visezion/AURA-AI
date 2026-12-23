"""Unit tests for the provider catalog, stored-key resolution, connector request shapes,
agent assignments and the spend gates added for "AI brains"."""

import json
import re
from datetime import UTC, datetime
from decimal import Decimal
from uuid import uuid4

import httpx
import pytest
from pydantic import SecretStr

from app.core.config import Settings
from app.gateway import service
from app.gateway.catalog import (
    CATALOG_VERSION,
    PRESETS,
    build_catalog,
    get_preset,
    preset_model_for,
    validate_settings,
)
from app.gateway.connectors import ProviderTarget, build_registry
from app.gateway.connectors.base import ConnectorCall
from app.gateway.connectors.openai_compatible import parse_model_list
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
    RouteStage,
)
from app.gateway.credentials import (
    CredentialBroker,
    credential_scope,
    make_secret_ref,
    parse_secret_ref,
)
from app.gateway.router import AgentPin, RouteCandidate, RoutingPolicy, route

NOW = datetime(2026, 12, 24, tzinfo=UTC)
ALL = frozenset(DataClassification)
OPEN_POLICY = RoutingPolicy(False, ALL)


def req(**overrides) -> GatewayRequest:
    values = {
        "tenant_id": uuid4(),
        "workspace_id": uuid4(),
        "agent_key": "content.writer",
        "task_class": "draft",
        "messages": (Message(role="user", content="hello world"),),
        "idempotency_key": "k",
    }
    values.update(overrides)
    return GatewayRequest(**values)


def cand(billing=BillingMode.PAY_AS_YOU_GO, model_id="m", **overrides) -> RouteCandidate:
    values = {
        "provider_config_id": uuid4(),
        "connector_type": "openai_compatible",
        "billing_mode": billing,
        "locality": Locality.REMOTE,
        "provider_classifications": ALL,
        "connector_classifications": ALL,
        "model": ModelSpec(
            id=model_id,
            context_tokens=100_000,
            max_output_tokens=4096,
            capabilities=(Capability.TEXT, Capability.JSON_OUTPUT),
            input_cost_per_mtok_usd=Decimal(3),
            output_cost_per_mtok_usd=Decimal(15),
        ),
    }
    values.update(overrides)
    return RouteCandidate(**values)


def run_route(candidates, policy=OPEN_POLICY, pin=None, request=None):
    return route(request or req(), policy, candidates, input_tokens=10, now=NOW, pin=pin)


# ---------------------------------------------------------------- catalog


def test_catalog_covers_every_requested_provider_and_is_consistent() -> None:
    keys = {p.key for p in PRESETS}
    assert {
        "anthropic",
        "openai",
        "gemini",
        "mistral",
        "groq",
        "deepseek",
        "xai",
        "openrouter",
        "together",
        "fireworks",
        "perplexity",
        "azure_openai",
        "ollama",
        "lm_studio",
        "vllm",
        "custom_openai",
    } <= keys
    assert len(keys) == len(PRESETS)
    registry = build_registry(httpx.AsyncClient(), CredentialBroker(environ={}), include_fake=False)
    for preset in PRESETS:
        assert preset.connector_type in registry
        manifest = registry.get(preset.connector_type).manifest
        assert preset.billing_mode in manifest.billing_modes_supported
        validate_settings(preset.settings)  # presets only use allow-listed settings
        if preset.category == "local":
            assert preset.billing_mode is BillingMode.LOCAL_NO_INCREMENTAL_COST
            assert preset.locality is Locality.LOCAL
        if preset.category == "cloud":
            assert preset.locality is Locality.REMOTE
            assert preset.billing_mode is not BillingMode.LOCAL_NO_INCREMENTAL_COST
            assert preset.base_url.startswith("https://") or preset.base_url_template
        for model in preset.models:
            assert model.context_tokens > 0
            assert preset.requires_api_key or preset.category != "cloud"


def test_catalog_marks_local_presets_unavailable_where_private_hosts_are_disabled() -> None:
    saas = build_catalog(private_hosts_allowed=False)
    selfhost = build_catalog(private_hosts_allowed=True)
    assert saas.version == CATALOG_VERSION
    assert next(p for p in saas.presets if p.key == "ollama").available is False
    assert next(p for p in saas.presets if p.key == "openai").available is True
    assert all(p.available for p in selfhost.presets)


def test_ollama_preset_points_at_the_bundled_container_only_when_it_is_an_internal_host() -> None:
    def ollama(catalog):
        return next(p for p in catalog.presets if p.key == "ollama")

    bundled = build_catalog(private_hosts_allowed=True, internal_hosts=["ollama"])
    assert ollama(bundled).base_url == "http://ollama:11434"
    assert ollama(build_catalog(private_hosts_allowed=True)).base_url == "http://localhost:11434"
    # Other local presets keep their defaults; the static catalog is never mutated.
    assert (
        next(p for p in bundled.presets if p.key == "lm_studio").base_url
        == "http://localhost:1234/v1"
    )
    assert next(p for p in PRESETS if p.key == "ollama").base_url == "http://localhost:11434"


def test_unverified_presets_are_labelled_and_never_carry_secrets() -> None:
    unverified = {p.key for p in PRESETS if not p.verified}
    assert {"azure_openai", "xai", "perplexity"} <= unverified
    dumped = json.dumps(build_catalog(private_hosts_allowed=True).model_dump(mode="json"))
    assert not re.search(r"sk-[A-Za-z0-9]{12,}", dumped)  # hints are placeholders, not keys


def test_provider_settings_are_allow_listed() -> None:
    assert validate_settings({"auth_style": "api-key"}) == {"auth_style": "api-key"}
    for bad in (
        {"proxy": "http://evil"},
        {"auth_style": "digest"},
        {"api_version": "x" * 200},
        {"api_version": ""},
        {"probe_model": "a\nb"},
    ):
        with pytest.raises(ValueError):
            validate_settings(bad)


def test_discovered_models_use_catalog_limits_by_exact_or_prefix_match() -> None:
    assert preset_model_for("anthropic", "claude-sonnet-4-5").context_tokens == 200_000
    assert preset_model_for("anthropic", "claude-sonnet-4-5-20250929") is not None
    assert preset_model_for("anthropic", "unknown-model") is None
    assert preset_model_for(None, "gpt-4o") is None
    discovered = service._enrich_discovered(
        "openai",
        [
            ModelSpec(id="gpt-4o", context_tokens=8192),
            ModelSpec(id="brand-new", context_tokens=8192),
        ],
    )
    by_id = {d.model.id: d for d in discovered}
    assert by_id["gpt-4o"].limits_known and by_id["gpt-4o"].model.context_tokens == 128_000
    assert not by_id["brand-new"].limits_known


def test_model_list_parsing_handles_openai_openrouter_together_and_gemini_shapes() -> None:
    openai = parse_model_list(
        {"data": [{"id": "gpt-4o"}, {"id": "whisper-1"}, {"id": "text-embedding-3-small"}]}
    )
    assert {m.id for m in openai} == {"gpt-4o", "text-embedding-3-small"}
    embed = next(m for m in openai if m.id.startswith("text-embedding"))
    assert embed.capabilities == (Capability.EMBEDDINGS,)

    openrouter = parse_model_list(
        {
            "data": [
                {
                    "id": "vendor/model",
                    "context_length": 65_536,
                    "pricing": {"prompt": "0.000003", "completion": "0.000015"},
                    "top_provider": {"max_completion_tokens": 8192},
                },
                {"id": "router/auto", "pricing": {"prompt": "-1", "completion": "-1"}},
            ]
        }
    )
    priced = next(m for m in openrouter if m.id == "vendor/model")
    assert priced.context_tokens == 65_536 and priced.max_output_tokens == 8192
    assert priced.input_cost_per_mtok_usd == Decimal(3)
    assert next(m for m in openrouter if m.id == "router/auto").input_cost_per_mtok_usd is None

    together = parse_model_list(
        [{"id": "meta/llama", "context_length": 8000, "pricing": {"input": 0.88, "output": 0.88}}]
    )
    assert together[0].output_cost_per_mtok_usd == Decimal("0.88")

    gemini = parse_model_list({"data": [{"id": "models/gemini-2.5-pro"}]})
    assert gemini[0].id == "gemini-2.5-pro"

    with pytest.raises(GatewayError):
        parse_model_list({"unexpected": True})


# ---------------------------------------------------------------- secret refs and the broker


def test_secret_reference_roundtrip_and_validation() -> None:
    secret_id = uuid4()
    assert parse_secret_ref(make_secret_ref(secret_id)) == secret_id
    for bad in ("secret:abc", "secret:", f"secret:{secret_id}x", "env:AURA_AI_KEY_X"):
        with pytest.raises(ValueError):
            parse_secret_ref(bad)


def test_broker_resolves_secret_refs_only_from_the_active_scope() -> None:
    broker = CredentialBroker(environ={})
    ref = make_secret_ref(uuid4())
    with pytest.raises(GatewayError) as outside:
        broker.resolve(ref)
    assert outside.value.message == "credential_unavailable"

    with credential_scope({ref: "sk-live-123456"}):
        assert broker.resolve(ref) == "sk-live-123456"
        other = make_secret_ref(uuid4())  # a reference that was not resolved for this call
        with pytest.raises(GatewayError) as unresolved:
            broker.resolve(other)
        assert unresolved.value.message == "credential_unavailable"
    with pytest.raises(GatewayError):  # scope is gone after the block
        broker.resolve(ref)
    with pytest.raises(GatewayError) as malformed:
        broker.resolve("secret:not-a-uuid")
    assert malformed.value.message == "credential_reference_invalid"


def test_errors_and_views_never_contain_the_api_key() -> None:
    key = "sk-super-secret-value-12345"
    payload = service.ProviderInput(display_name="x", api_key=SecretStr(key))
    assert key not in repr(payload) and key not in str(payload)
    assert key not in payload.model_dump_json()
    with pytest.raises(GatewayError) as error:
        with credential_scope({}):
            CredentialBroker(environ={}).resolve(make_secret_ref(uuid4()))
    assert key not in str(error.value)


def _manifest(connector_type="openai_compatible"):
    registry = build_registry(httpx.AsyncClient(), CredentialBroker(environ={}), include_fake=False)
    return registry.get(connector_type).manifest


def test_validate_provider_handles_api_keys_and_secret_refs() -> None:
    manifest = _manifest()
    settings = Settings(environment="development")
    base = {"display_name": "p", "base_url": "https://api.example.com/v1"}

    ok = service._validate_provider(
        manifest,
        service.ProviderInput(**base, api_key=SecretStr("sk-abcdefgh12345678")),
        settings,
    )
    assert ok.api_key == "sk-abcdefgh12345678" and ok.credential_ref is None

    for bad_key in ("short", "has space in it 123456", "x" * 5000):
        with pytest.raises(service.GatewayServiceError) as bad:
            service._validate_provider(
                manifest, service.ProviderInput(**base, api_key=SecretStr(bad_key)), settings
            )
        assert bad.value.code == "api_key_invalid"
        assert bad_key not in str(bad.value) and bad_key not in (bad.value.detail or "")

    # A client can never name a stored secret: only an existing one may be kept on update.
    foreign = make_secret_ref(uuid4())
    with pytest.raises(service.GatewayServiceError) as supplied:
        service._validate_provider(
            manifest, service.ProviderInput(**base, credential_ref=foreign), settings
        )
    assert supplied.value.code == "invalid_credential_ref"
    kept = service._validate_provider(
        manifest,
        service.ProviderInput(**base, credential_ref=foreign),
        settings,
        current_ref=foreign,
    )
    assert kept.credential_ref == foreign

    with pytest.raises(service.GatewayServiceError) as conflict:
        service._validate_provider(
            manifest,
            service.ProviderInput(
                **base, credential_ref="env:AURA_AI_KEY_X", api_key=SecretStr("sk-abcdefgh12345678")
            ),
            settings,
        )
    assert conflict.value.code == "api_key_and_credential_ref_conflict"


def test_env_refs_keep_the_saas_namespace_confinement_and_azure_needs_api_version() -> None:
    manifest = _manifest()
    tenant = uuid4()
    saas = Settings(environment="production", deployment_model="cloud_saas")
    with pytest.raises(service.GatewayServiceError) as shared:
        service._validate_provider(
            manifest,
            service.ProviderInput(
                display_name="p",
                base_url="https://api.example.com/v1",
                credential_ref="env:AURA_AI_KEY_PLATFORM",
            ),
            saas,
            tenant,
        )
    assert shared.value.code == "invalid_credential_ref"

    with pytest.raises(service.GatewayServiceError) as azure:
        service._validate_provider(
            manifest,
            service.ProviderInput(
                display_name="az",
                base_url="https://r.openai.azure.com/openai",
                settings={"url_style": "azure_deployments"},
            ),
            Settings(environment="development"),
        )
    assert azure.value.code == "azure_api_version_required"
    with pytest.raises(service.GatewayServiceError) as unknown:
        service._validate_provider(
            manifest,
            service.ProviderInput(
                display_name="p", base_url="https://api.example.com/v1", preset_key="nope"
            ),
            Settings(environment="development"),
        )
    assert unknown.value.code == "unknown_preset"


# ---------------------------------------------------------------- connector request shapes


def registry_for(handler, environ=None):
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return build_registry(client, CredentialBroker(environ=environ or {}), include_fake=False)


def target(connector_type, ref, extra=None, base="https://provider.test/v1") -> ProviderTarget:
    return ProviderTarget(
        id=uuid4(),
        connector_type=connector_type,
        base_url=base,
        credential_ref=ref,
        billing_mode=BillingMode.PAY_AS_YOU_GO,
        locality=Locality.REMOTE,
        extra=extra or {},
    )


def call(model="gpt-4o", **overrides) -> ConnectorCall:
    values = {
        "model": model,
        "messages": (
            Message(role="system", content="be brief"),
            Message(role="user", content="hi"),
        ),
        "max_output_tokens": 64,
        "temperature": 0.3,
    }
    values.update(overrides)
    return ConnectorCall(**values)


OK_CHAT = {
    "choices": [{"message": {"content": "hello"}, "finish_reason": "stop"}],
    "usage": {"prompt_tokens": 3, "completion_tokens": 1},
}


async def test_openai_shape_bearer_auth_and_completion_token_parameter() -> None:
    seen: list[httpx.Request] = []

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return httpx.Response(200, json=OK_CHAT)

    ref = make_secret_ref(uuid4())
    connector = registry_for(handler).get("openai_compatible")
    openai = target(
        "openai_compatible",
        ref,
        {"max_tokens_param": "max_completion_tokens", "no_temperature_prefixes": "o1,o3,gpt-5"},
        base="https://api.openai.com/v1",
    )
    with credential_scope({ref: "sk-test-key-123456"}):
        out = await connector.generate(openai, call())
        await connector.generate(openai, call(model="gpt-5-mini"))
    assert out.text == "hello" and out.usage.input_tokens == 3
    first, second = (json.loads(r.content) for r in seen)
    assert str(seen[0].url) == "https://api.openai.com/v1/chat/completions"
    assert seen[0].headers["authorization"] == "Bearer sk-test-key-123456"
    assert first["max_completion_tokens"] == 64 and "max_tokens" not in first
    assert first["temperature"] == 0.3
    assert "temperature" not in second  # reasoning models reject a custom temperature


async def test_azure_openai_shape_deployment_url_api_key_header_and_version() -> None:
    seen: list[httpx.Request] = []

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        if r.url.path.endswith("/embeddings"):
            return httpx.Response(
                200, json={"data": [{"index": 0, "embedding": [0.1, 0.2]}], "usage": {}}
            )
        return httpx.Response(200, json=OK_CHAT)

    ref = make_secret_ref(uuid4())
    azure = target(
        "openai_compatible",
        ref,
        {
            "auth_style": "api-key",
            "url_style": "azure_deployments",
            "api_version": "2024-10-21",
            "max_tokens_param": "max_completion_tokens",
        },
        base="https://res.openai.azure.com/openai",
    )
    connector = registry_for(handler).get("openai_compatible")
    with credential_scope({ref: "azure-key-123456"}):
        await connector.generate(azure, call(model="my-deploy"))
        vectors = await connector.embed(azure, "embed-deploy", ["a"])
        health = await connector.health(azure)
        assert await connector.discover_models(azure) == ()
    chat = seen[0]
    assert str(chat.url) == (
        "https://res.openai.azure.com/openai/deployments/my-deploy/chat/completions"
        "?api-version=2024-10-21"
    )
    assert chat.headers["api-key"] == "azure-key-123456" and "authorization" not in chat.headers
    assert vectors.vectors == ((0.1, 0.2),)
    assert "/deployments/embed-deploy/embeddings" in str(seen[1].url)
    assert health.healthy and str(seen[2].url).endswith("/openai/models?api-version=2024-10-21")

    missing = target(
        "openai_compatible", ref, {"url_style": "azure_deployments"}, base="https://x.test/openai"
    )
    with credential_scope({ref: "azure-key-123456"}):
        with pytest.raises(GatewayError) as error:
            await connector.generate(missing, call())
    assert error.value.message == "azure_api_version_required"


async def test_anthropic_shape_headers_system_prompt_and_discovery() -> None:
    seen: list[httpx.Request] = []

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        if r.url.path == "/v1/models":
            return httpx.Response(200, json={"data": [{"id": "claude-sonnet-4-5"}]})
        return httpx.Response(
            200,
            json={
                "content": [{"type": "text", "text": "hi there"}],
                "usage": {"input_tokens": 4, "output_tokens": 2},
                "stop_reason": "end_turn",
            },
        )

    ref = make_secret_ref(uuid4())
    connector = registry_for(handler).get("anthropic")
    claude = target("anthropic", ref, base="https://api.anthropic.com")
    with credential_scope({ref: "sk-ant-test-123456"}):
        out = await connector.generate(claude, call(model="claude-sonnet-4-5", temperature=1.7))
        models = await connector.discover_models(claude)
    request = seen[0]
    body = json.loads(request.content)
    assert str(request.url) == "https://api.anthropic.com/v1/messages"
    assert request.headers["x-api-key"] == "sk-ant-test-123456"
    assert request.headers["anthropic-version"] == "2023-06-01"
    assert body["system"] == "be brief" and body["max_tokens"] == 64
    assert body["temperature"] == 1.0 and body["messages"] == [{"role": "user", "content": "hi"}]
    assert out.text == "hi there" and out.usage.output_tokens == 2
    assert [m.id for m in models] == ["claude-sonnet-4-5"]
    assert seen[1].url.path == "/v1/models"


async def test_gateway_error_for_missing_key_never_reaches_the_network() -> None:
    hits: list[httpx.Request] = []

    def handler(r: httpx.Request) -> httpx.Response:
        hits.append(r)
        return httpx.Response(200, json=OK_CHAT)

    connector = registry_for(handler).get("openai_compatible")
    ref = make_secret_ref(uuid4())
    with pytest.raises(GatewayError) as error:  # no credential scope: key not resolved
        await connector.generate(target("openai_compatible", ref), call())
    assert error.value.kind is ErrorKind.AUTH and hits == []


async def test_perplexity_style_chat_probe_health_and_local_no_auth() -> None:
    seen: list[httpx.Request] = []

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return httpx.Response(200, json=OK_CHAT)

    ref = make_secret_ref(uuid4())
    connector = registry_for(handler).get("openai_compatible")
    probe = target(
        "openai_compatible",
        ref,
        {"health_mode": "chat_probe", "probe_model": "sonar"},
        base="https://api.perplexity.ai",
    )
    with credential_scope({ref: "pplx-key-123456"}):
        assert (await connector.health(probe)).healthy
    body = json.loads(seen[0].content)
    assert seen[0].url.path == "/chat/completions"
    assert body["model"] == "sonar" and body["max_tokens"] == 1

    local = target("openai_compatible", None, {"auth_style": "none"}, base="http://lm:1234/v1")
    await connector.generate(local, call())
    assert "authorization" not in seen[-1].headers


# ---------------------------------------------------------------- router: assignments and gates


def test_assignment_orders_primary_then_fallbacks_and_hides_everything_else() -> None:
    a, b, c, d = cand(model_id="a"), cand(model_id="b"), cand(model_id="c"), cand(model_id="d")
    pin = AgentPin(
        b.provider_config_id,
        "b",
        (AgentPin(d.provider_config_id, "d"), AgentPin(a.provider_config_id, "a")),
    )
    decision = run_route([a, b, c, d], pin=pin)
    order = [s.candidate.model.id for s in decision.ranked]
    assert order == ["b", "d", "a"]
    unassigned = next(x for x in decision.explanation.candidates if x.model == "c")
    assert unassigned.stage is RouteStage.RESTRICTION and not unassigned.eligible
    assert decision.explanation.fallback_provider_config_ids == [
        d.provider_config_id,
        a.provider_config_id,
    ]
    assert decision.explanation.pinned_provider_config_id == b.provider_config_id


def test_assignment_never_bypasses_policy_gates_and_explains_the_block() -> None:
    paid_primary = cand(BillingMode.PAY_AS_YOU_GO, model_id="paid")
    free_fallback = cand(
        BillingMode.LOCAL_NO_INCREMENTAL_COST, model_id="free", locality=Locality.LOCAL
    )
    pin = AgentPin(
        paid_primary.provider_config_id, "paid", (AgentPin(free_fallback.provider_config_id),)
    )
    strict = RoutingPolicy(True, ALL)
    decision = run_route([paid_primary, free_fallback], strict, pin)
    assert [s.candidate.model.id for s in decision.ranked] == ["free"]
    blocked = next(x for x in decision.explanation.candidates if x.model == "paid")
    assert blocked.stage is RouteStage.SPEND
    assert blocked.reason == "zero_cost_mode_forbids_pay_as_you_go"

    only_paid = run_route([paid_primary], strict, AgentPin(paid_primary.provider_config_id, "paid"))
    assert only_paid.ranked == ()
    assert only_paid.blocked_error().kind is ErrorKind.POLICY_BLOCKED

    wrong_capability = run_route(
        [paid_primary],
        OPEN_POLICY,
        AgentPin(paid_primary.provider_config_id, "paid"),
        req(capabilities=(Capability.TEXT, Capability.TOOLS)),
    )
    assert wrong_capability.ranked == ()
    assert wrong_capability.explanation.candidates[0].stage is RouteStage.CAPABILITY


def test_assignment_without_model_uses_score_within_the_assigned_provider() -> None:
    provider = uuid4()
    cheap = cand(provider_config_id=provider, model_id="cheap")
    other = cand(model_id="other")
    decision = run_route([cheap, other], pin=AgentPin(provider))
    assert [s.candidate.model.id for s in decision.ranked] == ["cheap"]


def test_spend_cap_gates_paid_providers_when_zero_cost_is_off() -> None:
    paid = cand(BillingMode.PAY_AS_YOU_GO, model_id="paid")
    unknown = cand(BillingMode.UNKNOWN, model_id="unknown")
    local = cand(BillingMode.LOCAL_NO_INCREMENTAL_COST, model_id="local", locality=Locality.LOCAL)
    unpriced = cand(
        BillingMode.PAY_AS_YOU_GO,
        model_id="unpriced",
        model=ModelSpec(id="unpriced", context_tokens=100_000, capabilities=(Capability.TEXT,)),
    )

    def policy(spent: str, cap: str | None = "10") -> RoutingPolicy:
        return RoutingPolicy(
            False,
            ALL,
            monthly_spend_cap_usd=Decimal(cap) if cap else None,
            month_spend_usd=Decimal(spent),
        )

    decision = run_route([paid, unknown, local, unpriced], policy("1"))
    assert {s.candidate.model.id for s in decision.ranked} == {"paid", "local"}
    reasons = {x.model: x.reason for x in decision.explanation.candidates if not x.eligible}
    assert reasons["unknown"] == "spend_cap_billing_unknown"
    assert reasons["unpriced"] == "spend_cap_model_price_unknown"

    exhausted = run_route([paid, local], policy("10"))
    assert [s.candidate.model.id for s in exhausted.ranked] == ["local"]
    assert next(x for x in exhausted.explanation.candidates if x.model == "paid").reason == (
        "monthly_spend_cap_reached"
    )
    near = run_route([paid], policy("9.9999"), request=req(max_output_tokens=4096))
    assert near.ranked == ()  # worst case (4096 output tokens at $15/Mtok) would exceed the cap
    assert near.explanation.candidates[0].reason == "monthly_spend_cap_would_be_exceeded"

    uncapped = run_route([paid, unknown, unpriced], policy("999999", None))
    assert len(uncapped.ranked) == 3  # explicit "no cap" choice keeps today's behaviour


def test_spend_cap_is_ignored_while_zero_cost_mode_decides() -> None:
    paid = cand(BillingMode.PAY_AS_YOU_GO)
    strict = RoutingPolicy(True, ALL, monthly_spend_cap_usd=Decimal(100))
    decision = run_route([paid], strict)
    assert decision.ranked == ()
    assert decision.explanation.candidates[0].reason == "zero_cost_mode_forbids_pay_as_you_go"


# ---------------------------------------------------------------- catalog lookups used by the API


def test_get_preset_and_agent_directory_cover_real_agent_keys() -> None:
    from app.api.routes.ai_gateway import agent_directory
    from app.gateway.embed import EMBEDDING_AGENT_KEY

    assert get_preset("openai").connector_type == "openai_compatible"
    assert get_preset("missing") is None
    keys = {entry.agent_key for entry in agent_directory()}
    assert {
        "content.writer",
        "content.reviewer",
        "marketing.director",
        "research.market",
        "research.seo",
        EMBEDDING_AGENT_KEY,
    } <= keys
    embeddings = next(e for e in agent_directory() if e.agent_key == EMBEDDING_AGENT_KEY)
    assert embeddings.required_capabilities == [Capability.EMBEDDINGS]
