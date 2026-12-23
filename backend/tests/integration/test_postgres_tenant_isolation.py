import asyncio
import os
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine

from app.core.authentication import IdentityPrincipal
from app.core.authorization import (
    AuthorizationDeniedError,
    Permission,
    authorize_membership,
)
from app.core.catalog import identity_workspaces, workspace_products
from app.core.entitlements import (
    EntitlementDeniedError,
    commit_reservation,
    reserve_quota,
)
from app.core.products import register_product
from app.core.tenancy import RUNTIME_DATABASE_ROLE, tenant_transaction

ADMIN_DATABASE_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_DATABASE_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL tenant-isolation test URLs are not configured",
)


@dataclass(frozen=True)
class TenantFixture:
    engine: AsyncEngine
    tenant_a: UUID
    tenant_b: UUID
    workspace_a: UUID
    workspace_b: UUID
    user_a: UUID


@pytest_asyncio.fixture
async def tenant_database() -> AsyncIterator[TenantFixture]:
    assert ADMIN_DATABASE_URL is not None
    assert APP_DATABASE_URL is not None
    backend_dir = Path(__file__).parents[2]
    migration_environment = os.environ.copy()
    migration_environment["AURA_MIGRATION_DATABASE_URL"] = ADMIN_DATABASE_URL
    migration = await asyncio.create_subprocess_exec(  # noqa: S603
        sys.executable,
        "-m",
        "alembic",
        "-c",
        "alembic.ini",
        "upgrade",
        "head",
        cwd=backend_dir,
        env=migration_environment,
    )
    if await migration.wait() != 0:
        raise RuntimeError("Tenant foundation migration failed")

    admin_engine = create_async_engine(ADMIN_DATABASE_URL)
    tenant_a, tenant_b = uuid4(), uuid4()
    workspace_a, workspace_b = uuid4(), uuid4()
    user_a = uuid4()
    async with admin_engine.begin() as connection:
        await connection.execute(
            text(
                """
                DO $$
                BEGIN
                    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aura_test_app') THEN
                        CREATE ROLE aura_test_app LOGIN PASSWORD 'aura-test' NOSUPERUSER
                            NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
                    END IF;
                END
                $$
                """
            )
        )
        await connection.execute(text("GRANT aura_runtime TO aura_test_app"))
        await connection.execute(text("DELETE FROM organizations"))
        await connection.execute(text("DELETE FROM platform_users"))
        await connection.execute(text("DELETE FROM plans"))
        await connection.execute(text("DELETE FROM entitlement_definitions"))
        await connection.execute(
            text(
                "INSERT INTO platform_users "
                "(id, identity_issuer, identity_subject, email_normalized, display_name) "
                "VALUES (:id, 'https://identity.example.test/realms/aura', "
                "'operator-a', :email, 'Operator A')"
            ),
            {"id": user_a, "email": f"{user_a}@example.test"},
        )
        await connection.execute(
            text(
                "INSERT INTO organizations (id, slug, name) "
                "VALUES (:tenant_a, 'tenant-a', 'Tenant A'), "
                "(:tenant_b, 'tenant-b', 'Tenant B')"
            ),
            {"tenant_a": tenant_a, "tenant_b": tenant_b},
        )
        await connection.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) "
                "VALUES (:workspace_a, :tenant_a, 'main', 'A Main'), "
                "(:workspace_b, :tenant_b, 'main', 'B Main')"
            ),
            {
                "workspace_a": workspace_a,
                "tenant_a": tenant_a,
                "workspace_b": workspace_b,
                "tenant_b": tenant_b,
            },
        )
        plan_id, plan_version_id = uuid4(), uuid4()
        await connection.execute(
            text("INSERT INTO plans (id, code, name) VALUES (:id, 'test', 'Test Plan')"),
            {"id": plan_id},
        )
        await connection.execute(
            text(
                "INSERT INTO plan_versions (id, plan_id, version, status) "
                "VALUES (:id, :plan_id, 1, 'active')"
            ),
            {"id": plan_version_id, "plan_id": plan_id},
        )
        await connection.execute(
            text(
                "INSERT INTO entitlement_definitions (key, unit, description) VALUES "
                "('ai.requests', 'request', 'AI requests'), "
                "('products.count', 'product', 'Registered products')"
            )
        )
        await connection.execute(
            text(
                "INSERT INTO plan_entitlements "
                "(plan_version_id, entitlement_key, enabled, limit_mode, limit_value) VALUES "
                "(:plan_version_id, 'ai.requests', true, 'finite', 5), "
                "(:plan_version_id, 'products.count', true, 'finite', 2)"
            ),
            {"plan_version_id": plan_version_id},
        )
        await connection.execute(
            text(
                "INSERT INTO subscriptions "
                "(id, tenant_id, plan_version_id, status, current_period_start, "
                "current_period_end) VALUES "
                "(:tenant_a_id, :tenant_a, :plan_version_id, 'active', "
                "now() - interval '1 day', now() + interval '1 day'), "
                "(:tenant_b_id, :tenant_b, :plan_version_id, 'active', "
                "now() - interval '1 day', now() + interval '1 day')"
            ),
            {
                "tenant_a_id": uuid4(),
                "tenant_a": tenant_a,
                "tenant_b_id": uuid4(),
                "tenant_b": tenant_b,
                "plan_version_id": plan_version_id,
            },
        )
        await connection.execute(
            text(
                "INSERT INTO memberships "
                "(id, tenant_id, workspace_id, user_id, status, role) "
                "VALUES (:id, :tenant_id, :workspace_id, :user_id, 'active', 'operator')"
            ),
            {
                "id": uuid4(),
                "tenant_id": tenant_a,
                "workspace_id": workspace_a,
                "user_id": user_a,
            },
        )
    await admin_engine.dispose()

    app_engine = create_async_engine(APP_DATABASE_URL, pool_size=2, max_overflow=0)
    yield TenantFixture(app_engine, tenant_a, tenant_b, workspace_a, workspace_b, user_a)
    await app_engine.dispose()


@pytest.mark.asyncio
async def test_tenant_can_only_read_its_organization_and_workspace(
    tenant_database: TenantFixture,
) -> None:
    async with AsyncSession(tenant_database.engine) as session:
        async with tenant_transaction(session, tenant_database.tenant_a):
            organizations = (
                (await session.execute(text("SELECT id FROM organizations ORDER BY id")))
                .scalars()
                .all()
            )
            workspaces = (
                (await session.execute(text("SELECT id FROM workspaces ORDER BY id")))
                .scalars()
                .all()
            )

    assert organizations == [tenant_database.tenant_a]
    assert workspaces == [tenant_database.workspace_a]


@pytest.mark.asyncio
async def test_tenant_cannot_insert_a_workspace_for_another_tenant(
    tenant_database: TenantFixture,
) -> None:
    async with AsyncSession(tenant_database.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, tenant_database.tenant_a):
                await session.execute(
                    text(
                        "INSERT INTO workspaces (id, tenant_id, slug, name) "
                        "VALUES (:id, :tenant_id, 'forbidden', 'Forbidden')"
                    ),
                    {"id": uuid4(), "tenant_id": tenant_database.tenant_b},
                )


@pytest.mark.asyncio
async def test_connection_pool_does_not_retain_tenant_context(
    tenant_database: TenantFixture,
) -> None:
    async with AsyncSession(tenant_database.engine) as session:
        async with tenant_transaction(session, tenant_database.tenant_a):
            visible = (
                await session.execute(text("SELECT count(*) FROM organizations"))
            ).scalar_one()
        assert visible == 1

    async with AsyncSession(tenant_database.engine) as session:
        async with session.begin():
            await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
            visible = (
                await session.execute(text("SELECT count(*) FROM organizations"))
            ).scalar_one()
        assert visible == 0


@pytest.mark.asyncio
async def test_runtime_role_cannot_read_platform_user_directory(
    tenant_database: TenantFixture,
) -> None:
    async with AsyncSession(tenant_database.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, tenant_database.tenant_a):
                await session.execute(text("SELECT id FROM platform_users"))


@pytest.mark.asyncio
async def test_verified_identity_can_receive_an_allowed_membership_permission(
    tenant_database: TenantFixture,
) -> None:
    identity = IdentityPrincipal(
        subject="operator-a",
        issuer="https://identity.example.test/realms/aura",
        audience="aura-api",
    )
    async with AsyncSession(tenant_database.engine) as session:
        context = await authorize_membership(
            session,
            identity,
            tenant_database.tenant_a,
            tenant_database.workspace_a,
            Permission.WORKSPACE_WRITE,
        )

    assert context.user_id == tenant_database.user_a
    assert context.role == "operator"


@pytest.mark.asyncio
async def test_membership_role_denies_ungranted_permission(
    tenant_database: TenantFixture,
) -> None:
    identity = IdentityPrincipal(
        subject="operator-a",
        issuer="https://identity.example.test/realms/aura",
        audience="aura-api",
    )
    async with AsyncSession(tenant_database.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await authorize_membership(
                session,
                identity,
                tenant_database.tenant_a,
                tenant_database.workspace_a,
                Permission.MEMBERSHIP_MANAGE,
            )


@pytest.mark.asyncio
async def test_identity_membership_cannot_cross_tenant_boundary(
    tenant_database: TenantFixture,
) -> None:
    identity = IdentityPrincipal(
        subject="operator-a",
        issuer="https://identity.example.test/realms/aura",
        audience="aura-api",
    )
    async with AsyncSession(tenant_database.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await authorize_membership(
                session,
                identity,
                tenant_database.tenant_b,
                tenant_database.workspace_b,
                Permission.WORKSPACE_READ,
            )


@pytest.mark.asyncio
async def test_entitlement_records_cannot_cross_tenant_boundary(
    tenant_database: TenantFixture,
) -> None:
    async with AsyncSession(tenant_database.engine) as session:
        async with tenant_transaction(session, tenant_database.tenant_a):
            visible_subscriptions = (
                (await session.execute(text("SELECT tenant_id FROM subscriptions"))).scalars().all()
            )

    assert visible_subscriptions == [tenant_database.tenant_a]

    async with AsyncSession(tenant_database.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, tenant_database.tenant_a):
                await session.execute(
                    text(
                        "INSERT INTO usage_events "
                        "(id, tenant_id, workspace_id, entitlement_key, quantity, "
                        "idempotency_key, occurred_at) VALUES "
                        "(:id, :tenant_id, :workspace_id, 'ai.requests', 1, "
                        "'cross-tenant-denied', now())"
                    ),
                    {
                        "id": uuid4(),
                        "tenant_id": tenant_database.tenant_b,
                        "workspace_id": tenant_database.workspace_b,
                    },
                )


@pytest.mark.asyncio
async def test_quota_reservation_and_usage_commit_are_idempotent(
    tenant_database: TenantFixture,
) -> None:
    async with AsyncSession(tenant_database.engine) as session:
        reservation = await reserve_quota(
            session,
            tenant_database.tenant_a,
            tenant_database.workspace_a,
            "ai.requests",
            3,
            "request-1",
        )
    async with AsyncSession(tenant_database.engine) as session:
        replay = await reserve_quota(
            session,
            tenant_database.tenant_a,
            tenant_database.workspace_a,
            "ai.requests",
            3,
            "request-1",
        )
    assert replay.reservation_id == reservation.reservation_id
    assert replay.idempotent_replay is True

    async with AsyncSession(tenant_database.engine) as session:
        first_event = await commit_reservation(
            session,
            tenant_database.tenant_a,
            tenant_database.workspace_a,
            reservation.reservation_id,
        )
    async with AsyncSession(tenant_database.engine) as session:
        replayed_event = await commit_reservation(
            session,
            tenant_database.tenant_a,
            tenant_database.workspace_a,
            reservation.reservation_id,
        )
    assert replayed_event == first_event


@pytest.mark.asyncio
async def test_quota_limit_denies_usage_beyond_remaining_capacity(
    tenant_database: TenantFixture,
) -> None:
    async with AsyncSession(tenant_database.engine) as session:
        await reserve_quota(
            session,
            tenant_database.tenant_a,
            tenant_database.workspace_a,
            "ai.requests",
            5,
            "full-limit",
        )
    async with AsyncSession(tenant_database.engine) as session:
        with pytest.raises(EntitlementDeniedError, match="quota_exceeded"):
            await reserve_quota(
                session,
                tenant_database.tenant_a,
                tenant_database.workspace_a,
                "ai.requests",
                1,
                "over-limit",
            )


@pytest.mark.asyncio
async def test_concurrent_reservations_cannot_both_consume_last_capacity(
    tenant_database: TenantFixture,
) -> None:
    async def attempt(key: str) -> str:
        async with AsyncSession(tenant_database.engine) as session:
            try:
                await reserve_quota(
                    session,
                    tenant_database.tenant_a,
                    tenant_database.workspace_a,
                    "ai.requests",
                    4,
                    key,
                )
            except EntitlementDeniedError as exc:
                return exc.code
            return "allowed"

    outcomes = await asyncio.gather(attempt("concurrent-a"), attempt("concurrent-b"))

    assert sorted(outcomes) == ["allowed", "quota_exceeded"]


@pytest.mark.asyncio
async def test_product_registration_is_idempotent_metered_and_audited(
    tenant_database: TenantFixture,
) -> None:
    identity = IdentityPrincipal(
        subject="operator-a",
        issuer="https://identity.example.test/realms/aura",
        audience="aura-api",
    )
    async with AsyncSession(tenant_database.engine) as session:
        created = await register_product(
            session,
            identity,
            tenant_database.tenant_a,
            tenant_database.workspace_a,
            slug="launch",
            name="Launch",
            description="First product",
            idempotency_key="product-request-1",
        )
    async with AsyncSession(tenant_database.engine) as session:
        replay = await register_product(
            session,
            identity,
            tenant_database.tenant_a,
            tenant_database.workspace_a,
            slug="launch",
            name="Launch",
            description="First product",
            idempotency_key="product-request-1",
        )
    assert replay.id == created.id
    assert replay.idempotent_replay is True

    async with AsyncSession(tenant_database.engine) as session:
        async with tenant_transaction(session, tenant_database.tenant_a):
            products = (await session.execute(text("SELECT count(*) FROM products"))).scalar_one()
            audits = (
                await session.execute(
                    text("SELECT count(*) FROM audit_events WHERE action = 'product.created'")
                )
            ).scalar_one()
            usage = (
                await session.execute(
                    text(
                        "SELECT count(*) FROM usage_events WHERE entitlement_key = 'products.count'"
                    )
                )
            ).scalar_one()

    assert (products, audits, usage) == (1, 1, 1)

    async with AsyncSession(tenant_database.engine) as session:
        async with tenant_transaction(session, tenant_database.tenant_b):
            tenant_b_visible = (
                await session.execute(text("SELECT count(*) FROM products"))
            ).scalar_one()
    assert tenant_b_visible == 0

    async with AsyncSession(tenant_database.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, tenant_database.tenant_b):
                await session.execute(
                    text(
                        "INSERT INTO products "
                        "(id, tenant_id, workspace_id, slug, name, status, version, "
                        "idempotency_key) VALUES "
                        "(:id, :tenant_id, :workspace_id, 'rls-denied', 'RLS Denied', "
                        "'active', 1, 'product-rls-denied')"
                    ),
                    {
                        "id": uuid4(),
                        "tenant_id": tenant_database.tenant_a,
                        "workspace_id": tenant_database.workspace_a,
                    },
                )


@pytest.mark.asyncio
async def test_product_registration_denies_cross_tenant_identity(
    tenant_database: TenantFixture,
) -> None:
    identity = IdentityPrincipal(
        subject="operator-a",
        issuer="https://identity.example.test/realms/aura",
        audience="aura-api",
    )
    async with AsyncSession(tenant_database.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await register_product(
                session,
                identity,
                tenant_database.tenant_b,
                tenant_database.workspace_b,
                slug="forbidden",
                name="Forbidden",
                description=None,
                idempotency_key="product-cross-tenant",
            )


@pytest.mark.asyncio
async def test_workspace_discovery_and_product_list_deny_other_tenants(
    tenant_database: TenantFixture,
) -> None:
    identity = IdentityPrincipal(
        subject="operator-a",
        issuer="https://identity.example.test/realms/aura",
        audience="aura-api",
    )
    async with AsyncSession(tenant_database.engine) as session:
        choices = await identity_workspaces(session, identity)
    assert [(choice.tenant_id, choice.workspace_id) for choice in choices] == [
        (tenant_database.tenant_a, tenant_database.workspace_a)
    ]
    async with AsyncSession(tenant_database.engine) as session:
        assert (
            await workspace_products(
                session, identity, tenant_database.tenant_a, tenant_database.workspace_a
            )
            == []
        )
    async with AsyncSession(tenant_database.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await workspace_products(
                session, identity, tenant_database.tenant_b, tenant_database.workspace_b
            )
