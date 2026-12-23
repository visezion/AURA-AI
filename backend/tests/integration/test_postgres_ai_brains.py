# ruff: noqa: F811, E501
"""Live PostgreSQL tests: stored provider keys, tenant isolation, assignments, spend policy."""

import json
import os
from decimal import Decimal
from uuid import UUID, uuid4

import httpx
import pytest
from pydantic import SecretStr
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from test_postgres_ai_gateway import (  # noqa: F401 - fixture is registered by import
    ADMIN_DATABASE_URL,
    APP_DATABASE_URL,
    Fixture,
    gateway_database,
    generate_request,
)

from app.core.authorization import AuthorizationDeniedError
from app.core.secrets import LocalKeyWrapper, SecretStore, SecretStoreError, rewrap_all
from app.core.tenancy import tenant_transaction
from app.gateway import service
from app.gateway.connectors import build_registry
from app.gateway.contracts import (
    BillingMode,
    Capability,
    DataClassification,
    ErrorKind,
    GatewayError,
    ModelSpec,
)
from app.gateway.credentials import (
    AI_KEY_PURPOSE,
    CredentialBroker,
    make_secret_ref,
    parse_secret_ref,
)
from app.gateway.executor import GatewayRuntime
from app.gateway.resilience import CircuitBreaker, MemoryCircuitStateStore

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL tenant-isolation test URLs are not configured",
)

KEY_A = "sk-tenant-a-secret-0123456789"
KEY_B = "sk-tenant-b-secret-9876543210"
CLASSES = (DataClassification.PUBLIC, DataClassification.INTERNAL)
MODEL = ModelSpec(
    id="gpt-test",
    context_tokens=100_000,
    max_output_tokens=4096,
    capabilities=(Capability.TEXT, Capability.JSON_OUTPUT),
    input_cost_per_mtok_usd=Decimal(100),
    output_cost_per_mtok_usd=Decimal(100),
)


def new_store(key_id: str = "k1") -> SecretStore:
    return SecretStore(LocalKeyWrapper({key_id: os.urandom(32)}, key_id))


class Upstream:
    """Mock OpenAI-compatible hosts; records the Authorization header seen per host."""

    def __init__(self) -> None:
        self.seen: list[tuple[str, str, str]] = []
        self.fail_hosts: set[str] = set()

    def handler(self, request: httpx.Request) -> httpx.Response:
        auth = request.headers.get("authorization", "")
        self.seen.append((request.url.host, request.url.path, auth))
        if request.url.host in self.fail_hosts:
            return httpx.Response(500, json={"error": "boom"})
        if request.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": [{"id": "gpt-4o"}, {"id": "whisper-1"}]})
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": f"from {request.url.host}"}}],
                "usage": {"prompt_tokens": 3, "completion_tokens": 1},
            },
        )


def make_runtime(upstream: Upstream) -> GatewayRuntime:
    client = httpx.AsyncClient(transport=httpx.MockTransport(upstream.handler))
    return GatewayRuntime(
        registry=build_registry(client, CredentialBroker(environ={}), include_fake=False),
        breaker=CircuitBreaker(MemoryCircuitStateStore()),
        max_retries=0,
    )


def manifest(runtime: GatewayRuntime):
    return runtime.registry.get("openai_compatible").manifest


async def add_provider(
    fx: Fixture,
    runtime: GatewayRuntime,
    store: SecretStore,
    tenant: UUID,
    identity,
    name: str,
    host: str,
    key: str | None,
    idem: str,
    **extra,
) -> service.ProviderView:
    payload = service.ProviderInput(
        display_name=name,
        base_url=f"https://{host}/v1",
        api_key=SecretStr(key) if key else None,
        billing_mode=BillingMode.PAY_AS_YOU_GO,
        models=(MODEL,),
        **extra,
    )
    async with AsyncSession(fx.engine) as session:
        return await service.create_provider(
            session,
            identity,
            tenant,
            "openai_compatible",
            manifest(runtime),
            payload,
            idem,
            fx.settings,
            store,
        )


async def allow_paid(fx: Fixture, tenant: UUID, identity, *, cap: str | None = "50") -> None:
    async with AsyncSession(fx.engine) as session:
        await service.put_policy(
            session,
            identity,
            tenant,
            zero_cost_mode=False,
            allowed_classifications=CLASSES,
            redact_emails=False,
            expected_version=0,
            idempotency_key=f"policy-{tenant}",
            monthly_spend_cap_usd=Decimal(cap) if cap else None,
            acknowledge_paid_providers=True,
            allow_uncapped_spend=cap is None,
        )


async def admin_rows(sql: str, **params):
    assert ADMIN_DATABASE_URL is not None
    engine = create_async_engine(ADMIN_DATABASE_URL)
    try:
        async with engine.begin() as connection:
            return (await connection.execute(text(sql), params)).all()
    finally:
        await engine.dispose()


async def admin_exec(sql: str, **params) -> None:
    assert ADMIN_DATABASE_URL is not None
    engine = create_async_engine(ADMIN_DATABASE_URL)
    try:
        async with engine.begin() as connection:
            await connection.execute(text(sql), params)
    finally:
        await engine.dispose()


# ---------------------------------------------------------------- stored keys


@pytest.mark.asyncio
async def test_api_key_is_stored_encrypted_never_returned_and_used_by_generate(
    gateway_database: Fixture,
) -> None:
    fx = gateway_database
    up = Upstream()
    runtime, store = make_runtime(up), new_store()
    view = await add_provider(
        fx, runtime, store, fx.tenant_a, fx.owner_a, "OpenAI", "api.one.test", KEY_A, "p1",
        preset_key="openai",
    )  # fmt: skip
    assert view.credential_configured and view.credential_kind == "secret"
    assert KEY_A not in view.model_dump_json()

    rows = await admin_rows(
        "SELECT id, tenant_id, purpose, ciphertext, wrapped_dek, nonce FROM encrypted_secrets"
    )
    assert len(rows) == 1 and rows[0].tenant_id == fx.tenant_a and rows[0].purpose == AI_KEY_PURPOSE
    assert KEY_A.encode() not in bytes(rows[0].ciphertext) + bytes(rows[0].wrapped_dek)
    stored = await admin_rows(
        "SELECT credential_ref FROM ai_provider_configs WHERE id = :i", i=view.id
    )
    assert stored[0].credential_ref == make_secret_ref(rows[0].id)

    await allow_paid(fx, fx.tenant_a, fx.owner_a)
    async with AsyncSession(fx.engine) as session:
        result = await service.generate(
            session, fx.owner_a, generate_request(fx, "g1"), runtime, fx.settings, store
        )
    assert result.text == "from api.one.test"
    assert up.seen[-1][2] == f"Bearer {KEY_A}"

    # Neither the audit trail nor the ledger holds key material.
    leaks = await admin_rows(
        "SELECT 1 FROM audit_events WHERE audit_events::text LIKE :k "
        "UNION ALL SELECT 1 FROM ai_requests WHERE ai_requests::text LIKE :k "
        "UNION ALL SELECT 1 FROM ai_provider_configs WHERE ai_provider_configs::text LIKE :k",
        k=f"%{KEY_A}%",
    )
    assert leaks == []
    actions = {r.action for r in await admin_rows("SELECT action FROM audit_events")}
    assert {
        "ai_provider.created",
        "ai_policy.zero_cost_disabled",
        "ai.request.succeeded",
    } <= actions


@pytest.mark.asyncio
async def test_secret_refs_never_resolve_across_tenants(gateway_database: Fixture) -> None:
    fx = gateway_database
    up = Upstream()
    runtime, store = make_runtime(up), new_store()
    a = await add_provider(
        fx, runtime, store, fx.tenant_a, fx.owner_a, "A", "a.one.test", KEY_A, "a1"
    )
    ref_a = (await admin_rows("SELECT credential_ref FROM ai_provider_configs"))[0].credential_ref
    secret_a = parse_secret_ref(ref_a)

    # 1. RLS: tenant B cannot even see the row.
    async with AsyncSession(fx.engine) as session:
        async with tenant_transaction(session, fx.tenant_b):
            seen = (await session.execute(text("SELECT id FROM encrypted_secrets"))).all()
    assert seen == []

    # 2. The store, asked by tenant B for tenant A's id, finds nothing.
    async with AsyncSession(fx.engine) as session:
        async with tenant_transaction(session, fx.tenant_b):
            with pytest.raises(SecretStoreError) as missing:
                await store.get_secret(session, fx.tenant_b, secret_a, AI_KEY_PURPOSE)
    assert missing.value.code == "secret_not_found"

    # 3. The broker-facing resolver for tenant B drops tenant A's reference.
    target_a = service.target_from_row(
        (await admin_rows("SELECT * FROM ai_provider_configs WHERE id = :i", i=a.id))[0]
    )
    async with AsyncSession(fx.engine) as session:
        assert (
            await service.resolve_credentials(session, fx.tenant_b, None, [target_a], store) == {}
        )
    async with AsyncSession(fx.engine) as session:
        resolved = await service.resolve_credentials(session, fx.tenant_a, None, [target_a], store)
    assert resolved == {ref_a: KEY_A}

    # 4. A provider of tenant B that (via tampering) points at A's secret cannot call out with it.
    b_provider = uuid4()
    await admin_exec(
        "INSERT INTO ai_provider_configs (id, tenant_id, connector_type, display_name, base_url, "
        "credential_ref, billing_mode, locality, allowed_classifications, models, "
        "idempotency_key) VALUES (:id, :t, 'openai_compatible', 'B', 'https://b.one.test/v1', "
        ":ref, 'pay_as_you_go', 'remote', '[\"public\", \"internal\"]'::jsonb, "
        "CAST(:models AS jsonb), 'b1')",
        id=b_provider,
        t=fx.tenant_b,
        ref=ref_a,
        models=json.dumps([MODEL.model_dump(mode="json")]),
    )
    await allow_paid(fx, fx.tenant_b, fx.owner_b)
    before = len(up.seen)
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(GatewayError) as denied:
            await service.generate(
                session,
                fx.owner_b,
                generate_request(fx, "gb", tenant_id=fx.tenant_b, workspace_id=fx.workspace_b),
                runtime,
                fx.settings,
                store,
            )
    assert denied.value.kind is ErrorKind.AUTH
    assert all(KEY_A not in entry[2] for entry in up.seen[before:])
    assert up.seen[before:] == []  # no request was even sent without a credential

    # 5. Ciphertext copied into tenant B's namespace fails authentication (AAD binds tenant).
    row = (await admin_rows("SELECT * FROM encrypted_secrets"))[0]
    copied = uuid4()
    await admin_exec(
        "INSERT INTO encrypted_secrets (id, tenant_id, workspace_id, purpose, key_id, nonce, "
        "ciphertext, wrapped_dek) VALUES (:id, :t, :w, :p, :k, :n, :c, :d)",
        id=copied,
        t=fx.tenant_b,
        w=fx.workspace_b,
        p=row.purpose,
        k=row.key_id,
        n=row.nonce,
        c=row.ciphertext,
        d=row.wrapped_dek,
    )
    async with AsyncSession(fx.engine) as session:
        async with tenant_transaction(session, fx.tenant_b):
            with pytest.raises(SecretStoreError):
                await store.get_secret(session, fx.tenant_b, copied, AI_KEY_PURPOSE)

    # 6. The API refuses a client-supplied reference to anyone's secret.
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(service.GatewayServiceError) as supplied:
            await service.create_provider(
                session,
                fx.owner_b,
                fx.tenant_b,
                "openai_compatible",
                manifest(runtime),
                service.ProviderInput(
                    display_name="steal", base_url="https://evil.test/v1", credential_ref=ref_a
                ),
                "steal",
                fx.settings,
                store,
            )
    assert supplied.value.code == "invalid_credential_ref"


@pytest.mark.asyncio
async def test_rotation_deletion_and_master_key_rewrap(gateway_database: Fixture) -> None:
    fx = gateway_database
    up = Upstream()
    runtime = make_runtime(up)
    key1, key2 = os.urandom(32), os.urandom(32)
    store_old = SecretStore(LocalKeyWrapper({"k1": key1}, "k1"))
    view = await add_provider(
        fx, runtime, store_old, fx.tenant_a, fx.owner_a, "OpenAI", "api.one.test", KEY_A, "p1"
    )
    await allow_paid(fx, fx.tenant_a, fx.owner_a)
    first_ref = (await admin_rows("SELECT credential_ref FROM ai_provider_configs"))[0]
    secret_id = parse_secret_ref(first_ref.credential_ref)

    # Only AI managers rotate; operators are denied. Bad keys are rejected without echoing.
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await service.rotate_provider_key(
                session, fx.operator_a, fx.tenant_a, view.id, SecretStr(KEY_B), "r0", store_old
            )
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(service.GatewayServiceError) as bad:
            await service.rotate_provider_key(
                session, fx.owner_a, fx.tenant_a, view.id, SecretStr("short"), "r0", store_old
            )
    assert bad.value.code == "api_key_invalid"

    async with AsyncSession(fx.engine) as session:
        rotated = await service.rotate_provider_key(
            session, fx.owner_a, fx.tenant_a, view.id, SecretStr(KEY_B), "r1", store_old
        )
    assert rotated.version == view.version + 1 and KEY_B not in rotated.model_dump_json()
    ref_after = (await admin_rows("SELECT credential_ref FROM ai_provider_configs"))[0]
    assert ref_after.credential_ref == first_ref.credential_ref  # re-sealed in place
    assert (await admin_rows("SELECT rotated_at FROM encrypted_secrets"))[0].rotated_at
    async with AsyncSession(fx.engine) as session:
        replay = await service.rotate_provider_key(
            session, fx.owner_a, fx.tenant_a, view.id, SecretStr(KEY_B), "r1", store_old
        )
    assert replay.idempotent_replay and replay.version == rotated.version

    async with AsyncSession(fx.engine) as session:
        await service.generate(
            session, fx.owner_a, generate_request(fx, "g1"), runtime, fx.settings, store_old
        )
    assert up.seen[-1][2] == f"Bearer {KEY_B}"

    # Master-key rotation: rewrap under k2, then only a ring holding k2 is needed.
    ring = SecretStore(LocalKeyWrapper({"k1": key1, "k2": key2}, "k2"))
    assert ADMIN_DATABASE_URL is not None
    admin_engine = create_async_engine(ADMIN_DATABASE_URL)
    async with AsyncSession(admin_engine) as session, session.begin():
        assert await rewrap_all(session, ring, "k2") == 1
    await admin_engine.dispose()
    only_k2 = SecretStore(LocalKeyWrapper({"k2": key2}, "k2"))
    async with AsyncSession(fx.engine) as session:
        async with tenant_transaction(session, fx.tenant_a):
            value = await only_k2.get_secret(session, fx.tenant_a, secret_id, AI_KEY_PURPOSE)
    assert value.decode() == KEY_B

    # Deleting the provider deletes its secret, idempotently, with an audit event.
    async with AsyncSession(fx.engine) as session:
        await service.delete_provider(session, fx.owner_a, fx.tenant_a, view.id, "d1", only_k2)
    async with AsyncSession(fx.engine) as session:
        await service.delete_provider(session, fx.owner_a, fx.tenant_a, view.id, "d1", only_k2)
    assert await admin_rows("SELECT 1 FROM encrypted_secrets") == []
    actions = {r.action for r in await admin_rows("SELECT action FROM audit_events")}
    assert {"ai_provider.key_rotated", "ai_provider.deleted"} <= actions


@pytest.mark.asyncio
async def test_unreadable_secret_fails_closed_without_calling_the_provider(
    gateway_database: Fixture,
) -> None:
    fx = gateway_database
    up = Upstream()
    runtime = make_runtime(up)
    store = new_store()
    await add_provider(
        fx, runtime, store, fx.tenant_a, fx.owner_a, "OpenAI", "x.one.test", KEY_A, "p1"
    )
    await allow_paid(fx, fx.tenant_a, fx.owner_a)
    wrong_ring = new_store("other")  # master key rotated away without rewrap
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(GatewayError) as error:
            await service.generate(
                session, fx.owner_a, generate_request(fx, "g1"), runtime, fx.settings, wrong_ring
            )
    assert error.value.kind is ErrorKind.AUTH and up.seen == []
    assert KEY_A not in str(error.value)


@pytest.mark.asyncio
async def test_probe_and_discovery_use_the_key_without_persisting_it(
    gateway_database: Fixture,
) -> None:
    fx = gateway_database
    up = Upstream()
    runtime, store = make_runtime(up), new_store()
    async with AsyncSession(fx.engine) as session:
        probe = await service.probe_provider(
            session,
            fx.owner_a,
            fx.tenant_a,
            "openai_compatible",
            manifest(runtime),
            service.ProviderInput(
                display_name="probe",
                base_url="https://api.one.test/v1",
                api_key=SecretStr(KEY_A),
                preset_key="openai",
            ),
            "probe-1",
            fx.settings,
            runtime,
        )
    assert probe.healthy and probe.discovery == "ok"
    assert [m.model.id for m in probe.models] == ["gpt-4o"]  # whisper filtered out
    assert probe.models[0].limits_known and probe.models[0].model.context_tokens == 128_000
    assert up.seen[0][2] == f"Bearer {KEY_A}"
    assert await admin_rows("SELECT 1 FROM encrypted_secrets") == []
    assert await admin_rows("SELECT 1 FROM ai_provider_configs") == []
    assert [r.action for r in await admin_rows("SELECT action FROM audit_events")] == [
        "ai_provider.probed"
    ]
    assert (
        await admin_rows(
            "SELECT 1 FROM audit_events WHERE audit_events::text LIKE :k", k=f"%{KEY_A}%"
        )
        == []
    )

    async with AsyncSession(fx.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await service.probe_provider(
                session, fx.operator_a, fx.tenant_a, "openai_compatible", manifest(runtime),
                service.ProviderInput(display_name="p", base_url="https://api.one.test/v1"),
                "probe-2", fx.settings, runtime,
            )  # fmt: skip

    saved = await add_provider(
        fx, runtime, store, fx.tenant_a, fx.owner_a, "Saved", "api.two.test", KEY_B, "p2"
    )
    async with AsyncSession(fx.engine) as session:
        discovered = await service.discover_provider_models(
            session, fx.owner_a, fx.tenant_a, saved.id, "disc-1", runtime, store
        )
    assert discovered.healthy and up.seen[-1][2] == f"Bearer {KEY_B}"
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(service.GatewayServiceError) as other_tenant:
            await service.discover_provider_models(
                session, fx.owner_b, fx.tenant_b, saved.id, "disc-2", runtime, store
            )
    assert other_tenant.value.code == "provider_not_found"


# ---------------------------------------------------------------- assignments


@pytest.mark.asyncio
async def test_agent_assignment_persists_orders_fallbacks_and_is_tenant_scoped(
    gateway_database: Fixture,
) -> None:
    fx = gateway_database
    up = Upstream()
    runtime, store = make_runtime(up), new_store()
    primary = await add_provider(
        fx, runtime, store, fx.tenant_a, fx.owner_a, "Primary", "primary.one.test", KEY_A, "p1"
    )
    backup = await add_provider(
        fx, runtime, store, fx.tenant_a, fx.owner_a, "Backup", "backup.one.test", KEY_B, "p2"
    )
    other = await add_provider(
        fx, runtime, store, fx.tenant_a, fx.owner_a, "Other", "other.one.test", KEY_B, "p3"
    )
    foreign = await add_provider(
        fx, runtime, store, fx.tenant_b, fx.owner_b, "Foreign", "foreign.one.test", KEY_B, "p4"
    )
    await allow_paid(fx, fx.tenant_a, fx.owner_a)

    async def put(agent, primary_id, fallbacks=(), key="a1", **kw):
        async with AsyncSession(fx.engine) as session:
            return await service.put_agent_route(
                session, fx.owner_a, fx.tenant_a, agent, primary_id, kw.pop("model", None),
                key, tuple(fallbacks), **kw,
            )  # fmt: skip

    route = await put(
        "content.writer",
        primary.id,
        [service.AgentTarget(provider_config_id=backup.id, model="gpt-test")],
        model="gpt-test",
    )
    assert route.version == 1 and [f.provider_config_id for f in route.fallbacks] == [backup.id]
    again = await put("content.writer", primary.id, key="a1")  # idempotent replay
    assert again.version == 1

    for bad, code in (
        ([service.AgentTarget(provider_config_id=foreign.id)], "provider_not_found"),
        ([service.AgentTarget(provider_config_id=uuid4())], "provider_not_found"),
        ([service.AgentTarget(provider_config_id=backup.id, model="nope")], "model_not_offered_by_provider"),
        ([service.AgentTarget(provider_config_id=primary.id)], "duplicate_assignment_target"),
        ([service.AgentTarget(provider_config_id=other.id, model=m) for m in "abcd"], "too_many_fallbacks"),
    ):  # fmt: skip
        with pytest.raises(service.GatewayServiceError) as error:
            await put("content.writer", primary.id, bad, key=f"bad-{code}")
        assert error.value.code == code
    with pytest.raises(service.GatewayServiceError) as stale:
        await put("content.writer", primary.id, [], key="a2", expected_version=7)
    assert stale.value.code == "version_conflict"

    # Routing honours the assignment: primary first, failover to the backup, never to "other".
    async with AsyncSession(fx.engine) as session:
        first = await service.generate(
            session,
            fx.owner_a,
            generate_request(fx, "g1", agent_key="content.writer"),
            runtime,
            fx.settings,
            store,
        )
    assert first.text == "from primary.one.test", first.route.model_dump_json()
    assert {c.reason for c in first.route.candidates if not c.eligible} == {"not_pinned"}
    up.fail_hosts.add("primary.one.test")
    async with AsyncSession(fx.engine) as session:
        second = await service.generate(
            session,
            fx.owner_a,
            generate_request(fx, "g2", agent_key="content.writer"),
            runtime,
            fx.settings,
            store,
        )
    assert second.text == "from backup.one.test"
    assert [f.provider_config_id for f in second.route.failovers] == [primary.id]
    assert all(host != "other.one.test" for host, _, _ in up.seen)

    # Visibility and clearing.
    async with AsyncSession(fx.engine) as session:
        listed = await service.list_agent_routes(session, fx.owner_a, fx.tenant_a)
    assert [r.agent_key for r in listed] == ["content.writer"]
    async with AsyncSession(fx.engine) as session:
        assert await service.list_agent_routes(session, fx.owner_b, fx.tenant_b) == []
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(service.GatewayServiceError) as cross:
            await service.delete_agent_route(
                session, fx.owner_b, fx.tenant_b, "content.writer", "del-b"
            )
    assert cross.value.code == "agent_route_not_found"
    async with AsyncSession(fx.engine) as session:
        await service.delete_agent_route(
            session, fx.owner_a, fx.tenant_a, "content.writer", "del-a"
        )
    async with AsyncSession(fx.engine) as session:
        assert await service.list_agent_routes(session, fx.owner_a, fx.tenant_a) == []
    actions = {r.action for r in await admin_rows("SELECT action FROM audit_events")}
    assert {"ai_agent_route.pinned", "ai_agent_route.cleared"} <= actions

    # Deleting a primary provider returns its agents to automatic routing (FK cascade).
    await put("content.writer", other.id, key="a9")
    async with AsyncSession(fx.engine) as session:
        await service.delete_provider(session, fx.owner_a, fx.tenant_a, other.id, "del-p", store)
    async with AsyncSession(fx.engine) as session:
        assert await service.list_agent_routes(session, fx.owner_a, fx.tenant_a) == []


# ---------------------------------------------------------------- spend policy


@pytest.mark.asyncio
async def test_zero_cost_switch_is_explicit_audited_and_the_cap_blocks_with_explanation(
    gateway_database: Fixture,
) -> None:
    fx = gateway_database
    up = Upstream()
    runtime, store = make_runtime(up), new_store()
    await add_provider(
        fx, runtime, store, fx.tenant_a, fx.owner_a, "Paid", "paid.one.test", KEY_A, "p1"
    )

    async with AsyncSession(fx.engine) as session:
        default = await service.get_policy(session, fx.owner_a, fx.tenant_a)
    assert default.zero_cost_mode is True and default.monthly_spend_cap_usd is None

    # Strict mode (default): the paid provider is blocked with a readable reason.
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(GatewayError) as blocked:
            await service.generate(
                session, fx.owner_a, generate_request(fx, "g0"), runtime, fx.settings, store
            )
    assert blocked.value.kind is ErrorKind.POLICY_BLOCKED
    assert blocked.value.explanation.candidates[0].reason == "zero_cost_mode_forbids_pay_as_you_go"
    assert up.seen == []

    def put(**kw):
        async def run():
            async with AsyncSession(fx.engine) as session:
                return await service.put_policy(
                    session, fx.owner_a, fx.tenant_a, allowed_classifications=CLASSES,
                    redact_emails=False, **kw,
                )  # fmt: skip

        return run()

    for kwargs, code in (
        ({"zero_cost_mode": False}, "paid_providers_acknowledgement_required"),
        (
            {"zero_cost_mode": False, "acknowledge_paid_providers": True},
            "spend_cap_or_uncapped_acceptance_required",
        ),
        (
            {"zero_cost_mode": False, "acknowledge_paid_providers": True,
             "monthly_spend_cap_usd": Decimal(0)},
            "invalid_spend_cap",
        ),
    ):  # fmt: skip
        with pytest.raises(service.GatewayServiceError) as error:
            await put(expected_version=0, idempotency_key=f"pol-{code}", **kwargs)
        assert error.value.code == code
    assert (
        await admin_rows("SELECT 1 FROM ai_policy") == []
    )  # nothing changed by the rejected attempts

    enabled = await put(
        zero_cost_mode=False,
        expected_version=0,
        idempotency_key="pol-ok",
        monthly_spend_cap_usd=Decimal("1.00"),
        acknowledge_paid_providers=True,
    )
    assert enabled.zero_cost_mode is False and enabled.monthly_spend_cap_usd == Decimal("1.00")
    replay = await put(
        zero_cost_mode=False,
        expected_version=0,
        idempotency_key="pol-ok",
        monthly_spend_cap_usd=Decimal("1.00"),
        acknowledge_paid_providers=True,
    )
    assert replay.idempotent_replay and replay.version == enabled.version

    async with AsyncSession(fx.engine) as session:
        ok = await service.generate(
            session, fx.owner_a, generate_request(fx, "g1"), runtime, fx.settings, store
        )
    assert ok.text == "from paid.one.test" and ok.cost_certain

    # Pretend this month's spend reached the cap: the router blocks and explains.
    await admin_exec(
        "INSERT INTO ai_requests (id, tenant_id, workspace_id, actor_user_id, idempotency_key, "
        "request_hash, prompt_hash, agent_key, task_class, data_classification, outcome, "
        "cost_estimate_usd, cost_certain) SELECT gen_random_uuid(), :t, :w, user_id, 'prior', "
        "'h', 'h', 'writer', 'draft', 'internal', 'succeeded', 1.50, true FROM memberships "
        "WHERE tenant_id = :t LIMIT 1",
        t=fx.tenant_a,
        w=fx.workspace_a,
    )
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(GatewayError) as capped:
            await service.generate(
                session, fx.owner_a, generate_request(fx, "g2"), runtime, fx.settings, store
            )
    assert capped.value.kind is ErrorKind.POLICY_BLOCKED
    assert capped.value.explanation.candidates[0].reason == "monthly_spend_cap_reached"
    async with AsyncSession(fx.engine) as session:
        view = await service.get_policy(session, fx.owner_a, fx.tenant_a)
    assert view.month_spend_usd >= Decimal("1.50")
    async with AsyncSession(fx.engine) as session:
        other_tenant = await service.get_policy(session, fx.owner_b, fx.tenant_b)
    assert other_tenant.month_spend_usd == 0 and other_tenant.zero_cost_mode is True

    # Switching back on needs no acknowledgement and is audited distinctly.
    back = await put(
        zero_cost_mode=True,
        expected_version=enabled.version,
        idempotency_key="pol-back",
        monthly_spend_cap_usd=Decimal("1.00"),
    )
    assert back.zero_cost_mode is True
    actions = [
        r.action for r in await admin_rows("SELECT action FROM audit_events ORDER BY created_at")
    ]
    assert "ai_policy.zero_cost_disabled" in actions and "ai_policy.zero_cost_enabled" in actions
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await service.put_policy(
                session, fx.operator_a, fx.tenant_a, zero_cost_mode=True,
                allowed_classifications=CLASSES, redact_emails=False,
                expected_version=back.version, idempotency_key="pol-op",
            )  # fmt: skip
