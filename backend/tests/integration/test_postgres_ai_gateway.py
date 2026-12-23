import asyncio
import os
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID, uuid4

import httpx
import pytest
import pytest_asyncio
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine

from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.config import Settings
from app.core.tenancy import tenant_transaction
from app.gateway import service
from app.gateway.connectors import build_registry
from app.gateway.connectors.fake import MANIFEST as FAKE_MANIFEST
from app.gateway.contracts import (
    BillingMode,
    DataClassification,
    ErrorKind,
    GatewayError,
    GatewayRequest,
    Message,
)
from app.gateway.credentials import CredentialBroker
from app.gateway.executor import GatewayRuntime
from app.gateway.resilience import CircuitBreaker, MemoryCircuitStateStore

ADMIN_DATABASE_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_DATABASE_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")
ISSUER = "https://identity.example.test/realms/aura"

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL tenant-isolation test URLs are not configured",
)


@dataclass(frozen=True)
class Fixture:
    engine: AsyncEngine
    tenant_a: UUID
    tenant_b: UUID
    workspace_a: UUID
    workspace_b: UUID
    owner_a: IdentityPrincipal
    operator_a: IdentityPrincipal
    owner_b: IdentityPrincipal
    runtime: GatewayRuntime
    settings: Settings


def principal(subject: str) -> IdentityPrincipal:
    return IdentityPrincipal(subject=subject, issuer=ISSUER, audience="aura-api")


@pytest_asyncio.fixture
async def gateway_database() -> AsyncIterator[Fixture]:
    assert ADMIN_DATABASE_URL is not None
    assert APP_DATABASE_URL is not None
    migration = await asyncio.create_subprocess_exec(  # noqa: S603
        sys.executable,
        "-m",
        "alembic",
        "-c",
        "alembic.ini",
        "upgrade",
        "head",
        cwd=Path(__file__).parents[2],
        env={**os.environ, "AURA_MIGRATION_DATABASE_URL": ADMIN_DATABASE_URL},
    )
    if await migration.wait() != 0:
        raise RuntimeError("migration failed")

    tenant_a, tenant_b, workspace_a, workspace_b = uuid4(), uuid4(), uuid4(), uuid4()
    users = {name: uuid4() for name in ("owner-a", "operator-a", "owner-b")}
    admin_engine = create_async_engine(ADMIN_DATABASE_URL)
    async with admin_engine.begin() as connection:
        await connection.execute(
            text(
                "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = "
                "'aura_test_app') THEN CREATE ROLE aura_test_app LOGIN PASSWORD 'aura-test' "
                "NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; "
                "END IF; END $$"
            )
        )
        await connection.execute(text("GRANT aura_runtime TO aura_test_app"))
        for table in ("organizations", "platform_users", "plans", "entitlement_definitions"):
            await connection.execute(text(f"DELETE FROM {table}"))  # noqa: S608
        for subject, user_id in users.items():
            await connection.execute(
                text(
                    "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                    "email_normalized, display_name) VALUES (:id, :issuer, :subject, :email, :name)"
                ),
                {
                    "id": user_id,
                    "issuer": ISSUER,
                    "subject": subject,
                    "email": f"{user_id}@example.test",
                    "name": subject,
                },
            )
        await connection.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES "
                "(:a, 'tenant-a', 'Tenant A'), (:b, 'tenant-b', 'Tenant B')"
            ),
            {"a": tenant_a, "b": tenant_b},
        )
        await connection.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES "
                "(:wa, :a, 'main', 'A'), (:wb, :b, 'main', 'B')"
            ),
            {"wa": workspace_a, "a": tenant_a, "wb": workspace_b, "b": tenant_b},
        )
        plan_id, version_id = uuid4(), uuid4()
        await connection.execute(
            text("INSERT INTO plans (id, code, name) VALUES (:id, 'test', 'Test')"),
            {"id": plan_id},
        )
        await connection.execute(
            text(
                "INSERT INTO plan_versions (id, plan_id, version, status) "
                "VALUES (:id, :plan, 1, 'active')"
            ),
            {"id": version_id, "plan": plan_id},
        )
        await connection.execute(
            text(
                "INSERT INTO entitlement_definitions (key, unit, description) "
                "VALUES ('ai.requests.monthly', 'request', 'AI requests per month')"
            )
        )
        await connection.execute(
            text(
                "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, enabled, "
                "limit_mode, limit_value) VALUES (:v, 'ai.requests.monthly', true, 'finite', 2)"
            ),
            {"v": version_id},
        )
        for tenant in (tenant_a, tenant_b):
            await connection.execute(
                text(
                    "INSERT INTO subscriptions (id, tenant_id, plan_version_id, status, "
                    "current_period_start, current_period_end) VALUES (:id, :t, :v, 'active', "
                    "now() - interval '1 day', now() + interval '1 day')"
                ),
                {"id": uuid4(), "t": tenant, "v": version_id},
            )
        for subject, tenant, workspace, role in (
            ("owner-a", tenant_a, workspace_a, "owner"),
            ("operator-a", tenant_a, workspace_a, "operator"),
            ("owner-b", tenant_b, workspace_b, "owner"),
        ):
            await connection.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :t, :w, :u, 'active', :role)"
                ),
                {"id": uuid4(), "t": tenant, "w": workspace, "u": users[subject], "role": role},
            )
    await admin_engine.dispose()

    registry = build_registry(httpx.AsyncClient(), CredentialBroker(environ={}), include_fake=True)
    runtime = GatewayRuntime(
        registry=registry,
        breaker=CircuitBreaker(MemoryCircuitStateStore()),
        max_retries=0,
    )
    engine = create_async_engine(APP_DATABASE_URL, pool_size=2, max_overflow=0)
    yield Fixture(
        engine,
        tenant_a,
        tenant_b,
        workspace_a,
        workspace_b,
        principal("owner-a"),
        principal("operator-a"),
        principal("owner-b"),
        runtime,
        Settings(environment="development"),
    )
    await engine.dispose()


async def add_fake_provider(
    fx: Fixture, tenant: UUID, identity: IdentityPrincipal, name: str, key: str
) -> service.ProviderView:
    async with AsyncSession(fx.engine) as session:
        return await service.create_provider(
            session,
            identity,
            tenant,
            "fake",
            FAKE_MANIFEST,
            service.ProviderInput(display_name=name),
            key,
            fx.settings,
        )


def generate_request(fx: Fixture, key: str, **overrides) -> GatewayRequest:
    values = {
        "tenant_id": fx.tenant_a,
        "workspace_id": fx.workspace_a,
        "agent_key": "writer",
        "task_class": "draft",
        "messages": (Message(role="user", content="hello"),),
        "idempotency_key": key,
    }
    values.update(overrides)
    return GatewayRequest(**values)


@pytest.mark.asyncio
async def test_provider_configs_are_tenant_isolated(gateway_database: Fixture) -> None:
    fx = gateway_database
    provider = await add_fake_provider(fx, fx.tenant_a, fx.owner_a, "Local fake", "p-1")
    assert provider.billing_mode is BillingMode.LOCAL_NO_INCREMENTAL_COST

    async with AsyncSession(fx.engine) as session:
        async with tenant_transaction(session, fx.tenant_b):
            visible = (await session.execute(text("SELECT id FROM ai_provider_configs"))).all()
    assert visible == []

    async with AsyncSession(fx.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await service.list_providers(session, fx.owner_a, fx.tenant_b)
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await service.get_provider(session, fx.owner_b, fx.tenant_a, provider.id)
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(service.GatewayServiceError) as error:
            await service.get_provider(session, fx.owner_b, fx.tenant_b, provider.id)
    assert error.value.code == "provider_not_found"


@pytest.mark.asyncio
async def test_tenant_cannot_write_provider_or_ledger_rows_for_another_tenant(
    gateway_database: Fixture,
) -> None:
    fx = gateway_database
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, fx.tenant_a):
                await session.execute(
                    text(
                        "INSERT INTO ai_provider_configs (id, tenant_id, connector_type, "
                        "display_name, billing_mode, locality, allowed_classifications, "
                        "idempotency_key) VALUES (:id, :t, 'fake', 'x', "
                        "'local_no_incremental_cost', 'local', '[]'::jsonb, 'k')"
                    ),
                    {"id": uuid4(), "t": fx.tenant_b},
                )
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, fx.tenant_a):
                await session.execute(
                    text("INSERT INTO ai_policy (tenant_id, zero_cost_mode) VALUES (:t, false)"),
                    {"t": fx.tenant_b},
                )


@pytest.mark.asyncio
async def test_operator_cannot_manage_providers_or_policy(gateway_database: Fixture) -> None:
    fx = gateway_database
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await service.create_provider(
                session,
                fx.operator_a,
                fx.tenant_a,
                "fake",
                FAKE_MANIFEST,
                service.ProviderInput(display_name="nope"),
                "op-1",
                fx.settings,
            )
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await service.get_policy(session, fx.operator_a, fx.tenant_a)


@pytest.mark.asyncio
async def test_provider_create_is_idempotent_audited_and_policy_defaults_to_zero_cost(
    gateway_database: Fixture,
) -> None:
    fx = gateway_database
    first = await add_fake_provider(fx, fx.tenant_a, fx.owner_a, "Fake", "same-key")
    replay = await add_fake_provider(fx, fx.tenant_a, fx.owner_a, "Fake", "same-key")
    assert replay.id == first.id and replay.idempotent_replay

    async with AsyncSession(fx.engine) as session:
        async with tenant_transaction(session, fx.tenant_a):
            audits = (
                await session.execute(
                    text("SELECT action FROM audit_events WHERE action = 'ai_provider.created'")
                )
            ).all()
    assert len(audits) == 1

    async with AsyncSession(fx.engine) as session:
        policy = await service.get_policy(session, fx.owner_a, fx.tenant_a)
    assert policy.zero_cost_mode is True and policy.version == 0


@pytest.mark.asyncio
async def test_generate_records_metadata_only_ledger_meters_and_denies_cross_tenant(
    gateway_database: Fixture,
) -> None:
    fx = gateway_database
    await add_fake_provider(fx, fx.tenant_a, fx.owner_a, "Fake", "p-1")

    async with AsyncSession(fx.engine) as session:
        result = await service.generate(
            session, fx.owner_a, generate_request(fx, "req-1"), fx.runtime, fx.settings
        )
    assert result.outcome == "succeeded" and result.text.startswith("fake:")
    assert result.cost_estimate_usd == 0 and result.cost_certain

    async with AsyncSession(fx.engine) as session:
        replay = await service.generate(
            session, fx.owner_a, generate_request(fx, "req-1"), fx.runtime, fx.settings
        )
    assert replay.idempotent_replay and replay.request_id == result.request_id
    assert replay.text is None

    async with AsyncSession(fx.engine) as session:
        with pytest.raises(service.GatewayServiceError) as conflict:
            await service.generate(
                session,
                fx.owner_a,
                generate_request(fx, "req-1", messages=(Message(role="user", content="other"),)),
                fx.runtime,
                fx.settings,
            )
    assert conflict.value.code == "idempotency_conflict"

    async with AsyncSession(fx.engine) as session:
        async with tenant_transaction(session, fx.tenant_a, fx.workspace_a):
            columns = (
                (
                    await session.execute(
                        text(
                            "SELECT column_name FROM information_schema.columns "
                            "WHERE table_name = 'ai_requests'"
                        )
                    )
                )
                .scalars()
                .all()
            )
            ledger = (
                await session.execute(
                    text("SELECT outcome, prompt_hash, route_explanation FROM ai_requests")
                )
            ).all()
            usage = (
                await session.execute(
                    text(
                        "SELECT count(*) FROM usage_events "
                        "WHERE entitlement_key = 'ai.requests.monthly'"
                    )
                )
            ).scalar_one()
    assert not {"prompt", "response", "text", "messages"} & set(columns)
    assert len(ledger) == 1 and ledger[0].outcome == "succeeded" and usage == 1

    async with AsyncSession(fx.engine) as session:
        async with tenant_transaction(session, fx.tenant_b, fx.workspace_b):
            assert (await session.execute(text("SELECT id FROM ai_requests"))).all() == []
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, fx.tenant_a, fx.workspace_a):
                await session.execute(
                    text(
                        "INSERT INTO ai_requests (id, tenant_id, workspace_id, actor_user_id, "
                        "idempotency_key, request_hash, prompt_hash, agent_key, task_class, "
                        "data_classification) SELECT :id, :b, :wb, actor_user_id, 'x', 'h', 'h', "
                        "'a', 't', 'internal' FROM ai_requests LIMIT 1"
                    ),
                    {"id": uuid4(), "b": fx.tenant_b, "wb": fx.workspace_b},
                )
    # Tenant B has no members in tenant A: generation across tenants is denied.
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await service.generate(
                session, fx.owner_b, generate_request(fx, "req-x"), fx.runtime, fx.settings
            )


@pytest.mark.asyncio
async def test_generate_blocks_without_eligible_route_and_enforces_monthly_quota(
    gateway_database: Fixture,
) -> None:
    fx = gateway_database
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(GatewayError) as blocked:
            await service.generate(
                session, fx.owner_a, generate_request(fx, "none"), fx.runtime, fx.settings
            )
    assert blocked.value.kind is ErrorKind.POLICY_BLOCKED

    await add_fake_provider(fx, fx.tenant_a, fx.owner_a, "Fake", "p-1")
    for index in range(2):
        async with AsyncSession(fx.engine) as session:
            await service.generate(
                session,
                fx.owner_a,
                generate_request(fx, f"q-{index}"),
                fx.runtime,
                fx.settings,
            )
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(GatewayError) as over:
            await service.generate(
                session, fx.owner_a, generate_request(fx, "q-3"), fx.runtime, fx.settings
            )
    assert over.value.kind is ErrorKind.QUOTA

    async with AsyncSession(fx.engine) as session:
        async with tenant_transaction(session, fx.tenant_a, fx.workspace_a):
            outcomes = (
                await session.execute(
                    text("SELECT idempotency_key, outcome FROM ai_requests ORDER BY created_at")
                )
            ).all()
    assert {row.idempotency_key: row.outcome for row in outcomes} == {
        "none": "blocked",
        "q-0": "succeeded",
        "q-1": "succeeded",
        "q-3": "blocked",
    }


@pytest.mark.asyncio
async def test_restricted_data_blocked_when_tenant_policy_does_not_allow_it(
    gateway_database: Fixture,
) -> None:
    fx = gateway_database
    await add_fake_provider(fx, fx.tenant_a, fx.owner_a, "Fake", "p-1")
    async with AsyncSession(fx.engine) as session:
        with pytest.raises(GatewayError) as blocked:
            await service.generate(
                session,
                fx.owner_a,
                generate_request(fx, "r-1", data_classification=DataClassification.RESTRICTED),
                fx.runtime,
                fx.settings,
            )
    assert blocked.value.kind is ErrorKind.POLICY_BLOCKED
    reasons = {c.reason for c in blocked.value.explanation.candidates}
    assert "classification_not_allowed_by_tenant_policy" in reasons
