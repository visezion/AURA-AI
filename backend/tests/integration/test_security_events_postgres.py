from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.authentication import IdentityPrincipal
from app.core.catalog import identity_workspaces
from app.core.security_events import (
    RequestContext,
    SecurityEventRecorder,
    subject_hash,
)
from app.core.tenancy import RUNTIME_DATABASE_ROLE, tenant_transaction
from tests.integration.test_postgres_tenant_isolation import (
    ADMIN_DATABASE_URL,
    APP_DATABASE_URL,
    TenantFixture,
    tenant_database,  # noqa: F401 - imported pytest fixture
)

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL tenant-isolation test URLs are not configured",
)

ISSUER = "https://identity.example.test/realms/aura"
CONTEXT = RequestContext(ip_prefix="192.0.2.0/24", user_agent="pytest", correlation_id="corr-0001")


def _identity(subject: str, email: str | None = None, issuer: str = ISSUER) -> IdentityPrincipal:
    return IdentityPrincipal(
        subject=subject,
        issuer=issuer,
        audience="aura-api",
        email=email,
        email_verified=email is not None,
        display_name="Test Person",
    )


async def _provision(fixture: TenantFixture, identity: IdentityPrincipal):
    recorder = SecurityEventRecorder(async_sessionmaker(fixture.engine, expire_on_commit=False))
    return await recorder.provision_and_record_sign_in(identity, CONTEXT)


async def _admin_scalar(statement: str, **params: object):
    assert ADMIN_DATABASE_URL is not None
    engine = create_async_engine(ADMIN_DATABASE_URL)
    try:
        async with engine.connect() as connection:
            return (await connection.execute(text(statement), params)).all()
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_first_login_provisions_user_once_and_records_event(
    tenant_database: TenantFixture,  # noqa: F811
) -> None:
    identity = _identity("new-person", "New.Person@Example.test")
    first = await _provision(tenant_database, identity)
    second = await _provision(tenant_database, identity)
    other_issuer = await _provision(
        tenant_database, _identity("new-person", "x@example.test", "https://other.example.test")
    )

    assert first == second and other_issuer != first
    rows = await _admin_scalar(
        "SELECT email_normalized FROM platform_users WHERE id = :id", id=first
    )
    assert rows[0][0] == "new.person@example.test"
    events = await _admin_scalar(
        "SELECT event_type, outcome, issuer, subject_hash, user_id, ip_prefix "
        "FROM security_events WHERE user_id = :id",
        id=first,
    )
    assert len(events) == 2
    event = events[0]
    assert event.event_type == "sign_in_succeeded" and event.outcome == "success"
    assert event.subject_hash == subject_hash(ISSUER, "new-person")
    assert "new-person" not in "".join(str(value) for value in event)


@pytest.mark.asyncio
async def test_claimed_email_cannot_take_over_another_identity(
    tenant_database: TenantFixture,  # noqa: F811
) -> None:
    owner = await _provision(tenant_database, _identity("owner", "shared@example.test"))
    squatter = await _provision(tenant_database, _identity("squatter", "shared@example.test"))
    assert owner != squatter
    rows = await _admin_scalar(
        "SELECT email_normalized FROM platform_users WHERE id = :id", id=squatter
    )
    assert rows[0][0].endswith("@identity.invalid")


@pytest.mark.asyncio
async def test_runtime_role_can_only_insert_security_events(
    tenant_database: TenantFixture,  # noqa: F811
) -> None:
    recorder = SecurityEventRecorder(
        async_sessionmaker(tenant_database.engine, expire_on_commit=False)
    )
    before = [
        row[0]
        for row in await _admin_scalar(
            "SELECT reason FROM security_events WHERE reason IS NOT NULL"
        )
    ].count("invalid_state")
    await recorder.record("sign_in_failed", "failure", CONTEXT, reason="invalid_state")

    for statement in (
        "SELECT count(*) FROM security_events",
        "UPDATE security_events SET reason = 'tampered'",
        "DELETE FROM security_events",
    ):
        async with AsyncSession(tenant_database.engine) as session:
            with pytest.raises(DBAPIError):
                async with session.begin():
                    await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
                    await session.execute(text(statement))
    remaining = await _admin_scalar("SELECT reason FROM security_events WHERE reason IS NOT NULL")
    reasons = [row[0] for row in remaining]
    assert "tampered" not in reasons
    assert reasons.count("invalid_state") == before + 1


@pytest.mark.asyncio
async def test_tenant_context_cannot_read_security_events_or_platform_users(
    tenant_database: TenantFixture,  # noqa: F811
) -> None:
    await _provision(tenant_database, _identity("someone"))
    for table in ("security_events", "platform_users"):
        async with AsyncSession(tenant_database.engine) as session:
            with pytest.raises(DBAPIError):
                async with tenant_transaction(session, tenant_database.tenant_a):
                    await session.execute(text(f"SELECT * FROM {table}"))  # noqa: S608


@pytest.mark.asyncio
async def test_provisioned_identity_has_no_access_to_existing_tenants(
    tenant_database: TenantFixture,  # noqa: F811
) -> None:
    """Provisioning grants identity only; it never creates or exposes tenant membership."""
    newcomer = _identity(f"newcomer-{uuid4()}")
    await _provision(tenant_database, newcomer)
    async with AsyncSession(tenant_database.engine) as session:
        assert await identity_workspaces(session, newcomer) == []
    memberships = await _admin_scalar(
        "SELECT count(*) FROM memberships m JOIN platform_users u ON u.id = m.user_id "
        "WHERE u.identity_subject = :subject",
        subject=newcomer.subject,
    )
    assert memberships[0][0] == 0
