"""Live-PostgreSQL tests for jobs, emergency stops, stored objects and cross-tenant denial.

Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set (CI sets them).
"""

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
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.config import Settings
from app.core.emergency import engage_stop, is_stopped, list_active_stops, release_stop
from app.core.entitlements import IdempotencyConflictError
from app.core.jobs import (
    HANDLERS,
    HandlerSpec,
    JobContext,
    JobRetryableError,
    enqueue_job,
    execute_job,
    sweep_stale_jobs,
)
from app.core.malware import ScanVerdict
from app.core.objects import (
    ObjectError,
    get_servable_object,
    presign_download,
    register_object,
    upload_object_bytes,
)
from app.core.storage import LocalFilesystemStorage, PresignedRequest
from app.core.tenancy import tenant_transaction
from app.models import ScanStatus, StopCapability

ADMIN_DATABASE_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_DATABASE_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL platform test URLs are not configured",
)


@dataclass(frozen=True)
class Platform:
    engine: AsyncEngine
    admin: AsyncEngine
    tenant_a: UUID
    tenant_b: UUID
    workspace_a: UUID
    workspace_b: UUID
    admin_user: UUID
    viewer_user: UUID
    admin_identity: IdentityPrincipal
    viewer_identity: IdentityPrincipal

    @property
    def sessions(self) -> async_sessionmaker[AsyncSession]:
        return async_sessionmaker(self.engine, expire_on_commit=False)


class FakeValkey:
    """Counts semaphore slots; `capacity` simulates the per-tenant cap."""

    def __init__(self, capacity: int = 5) -> None:
        self.capacity, self.held = capacity, set()

    async def eval(self, script, numkeys, key, cap, ttl, member):
        if len(self.held) >= self.capacity:
            return 0
        self.held.add(member)
        return 1

    async def zrem(self, key, member):
        self.held.discard(member)


async def _noop_publisher(*args, **kwargs) -> None:
    published.append((args, kwargs))


published: list[tuple] = []


@pytest_asyncio.fixture
async def platform(tmp_path: Path) -> AsyncIterator[Platform]:
    assert ADMIN_DATABASE_URL and APP_DATABASE_URL
    environment = os.environ.copy()
    environment["AURA_MIGRATION_DATABASE_URL"] = ADMIN_DATABASE_URL
    migration = await asyncio.create_subprocess_exec(  # noqa: S603
        sys.executable,
        "-m",
        "alembic",
        "-c",
        "alembic.ini",
        "upgrade",
        "head",
        cwd=Path(__file__).parents[2],
        env=environment,
    )
    if await migration.wait() != 0:
        raise RuntimeError("migration failed")

    admin = create_async_engine(ADMIN_DATABASE_URL)
    tenant_a, tenant_b, workspace_a, workspace_b = uuid4(), uuid4(), uuid4(), uuid4()
    admin_user, viewer_user = uuid4(), uuid4()
    suffix = uuid4().hex[:8]
    identities = {
        user: IdentityPrincipal(
            subject=f"{name}-{suffix}",
            issuer="https://identity.example.test/realms/aura",
            audience="aura-api",
        )
        for user, name in ((admin_user, "platform-admin"), (viewer_user, "platform-viewer"))
    }
    async with admin.begin() as connection:
        await connection.execute(
            text(
                """
                DO $$ BEGIN
                    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aura_test_app') THEN
                        CREATE ROLE aura_test_app LOGIN PASSWORD 'aura-test' NOSUPERUSER
                            NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
                    END IF;
                END $$
                """
            )
        )
        await connection.execute(text("GRANT aura_runtime TO aura_test_app"))
        await connection.execute(text("DELETE FROM emergency_stops WHERE tenant_id IS NULL"))
        for user, identity in identities.items():
            await connection.execute(
                text(
                    "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                    "email_normalized, display_name) VALUES (:id, :issuer, :subject, :email, 'U')"
                ),
                {
                    "id": user,
                    "issuer": identity.issuer,
                    "subject": identity.subject,
                    "email": f"{user}@example.test",
                },
            )
        await connection.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES "
                "(:a, :sa, 'Platform A'), (:b, :sb, 'Platform B')"
            ),
            {"a": tenant_a, "b": tenant_b, "sa": f"pa-{suffix}", "sb": f"pb-{suffix}"},
        )
        await connection.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES "
                "(:wa, :a, 'main', 'A'), (:wb, :b, 'main', 'B')"
            ),
            {"wa": workspace_a, "wb": workspace_b, "a": tenant_a, "b": tenant_b},
        )
        for user, role in ((admin_user, "owner"), (viewer_user, "viewer")):
            await connection.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :t, :w, :u, 'active', :role)"
                ),
                {"id": uuid4(), "t": tenant_a, "w": workspace_a, "u": user, "role": role},
            )
        plan_id, version_id = uuid4(), uuid4()
        await connection.execute(
            text("INSERT INTO plans (id, code, name) VALUES (:id, :code, 'P')"),
            {"id": plan_id, "code": f"platform-{suffix}"},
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
                "VALUES ('storage.bytes', 'byte', 'Stored bytes') ON CONFLICT DO NOTHING"
            )
        )
        await connection.execute(
            text(
                "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, enabled, "
                "limit_mode, limit_value) VALUES (:v, 'storage.bytes', true, 'finite', 1000)"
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

    engine = create_async_engine(APP_DATABASE_URL, pool_size=4, max_overflow=0)
    yield Platform(
        engine,
        admin,
        tenant_a,
        tenant_b,
        workspace_a,
        workspace_b,
        admin_user,
        viewer_user,
        identities[admin_user],
        identities[viewer_user],
    )
    async with admin.begin() as connection:
        await connection.execute(text("DELETE FROM emergency_stops WHERE tenant_id IS NULL"))
        await connection.execute(
            text("DELETE FROM organizations WHERE id IN (:a, :b)"), {"a": tenant_a, "b": tenant_b}
        )
    await engine.dispose()
    await admin.dispose()


async def _count(platform: Platform, tenant: UUID, table: str) -> int:
    async with AsyncSession(platform.engine) as session:
        async with tenant_transaction(session, tenant):
            return (await session.execute(text(f"SELECT count(*) FROM {table}"))).scalar_one()  # noqa: S608


async def _job_row(platform: Platform, job_id: UUID):
    async with platform.admin.connect() as connection:
        return (
            await connection.execute(
                text(
                    "SELECT status, attempts, last_error_code, next_run_at FROM jobs WHERE id = :i"
                ),
                {"i": job_id},
            )
        ).one()


def _register(job_type: str, handler, max_attempts: int | None = None) -> None:
    HANDLERS[job_type] = HandlerSpec(handler, StopCapability.JOBS, max_attempts)


async def _ok(context: JobContext) -> None:
    return None


async def _boom(context: JobContext) -> None:
    raise JobRetryableError("upstream_unavailable")


# --- jobs --------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_jobs_are_tenant_isolated_and_enqueue_is_idempotent(platform: Platform) -> None:
    published.clear()
    async with AsyncSession(platform.engine) as session:
        first = await enqueue_job(
            session, platform.tenant_a, platform.workspace_a, "test.ok", {"id": "1"}, "k1",
            publisher=_noop_publisher,
        )  # fmt: skip
    async with AsyncSession(platform.engine) as session:
        replay = await enqueue_job(
            session, platform.tenant_a, platform.workspace_a, "test.ok", {"id": "1"}, "k1",
            publisher=_noop_publisher,
        )  # fmt: skip
        with pytest.raises(IdempotencyConflictError):
            await enqueue_job(
                session, platform.tenant_a, platform.workspace_a, "test.ok", {"id": "2"}, "k1",
                publisher=_noop_publisher,
            )  # fmt: skip
    assert replay.job_id == first.job_id and replay.idempotent_replay
    assert await _count(platform, platform.tenant_a, "jobs") == 1
    assert await _count(platform, platform.tenant_b, "jobs") == 0
    assert published, "the committed job must be published after commit"

    async with AsyncSession(platform.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, platform.tenant_b, platform.workspace_b):
                await session.execute(
                    text(
                        "INSERT INTO jobs (id, tenant_id, workspace_id, type, payload, "
                        "idempotency_key) VALUES (:id, :t, :w, 'test.ok', '{}', 'x')"
                    ),
                    {"id": uuid4(), "t": platform.tenant_a, "w": platform.workspace_a},
                )


@pytest.mark.asyncio
async def test_worker_cannot_run_a_job_under_another_tenants_context(platform: Platform) -> None:
    _register("test.ok", _ok)
    async with AsyncSession(platform.engine) as session:
        job = await enqueue_job(
            session, platform.tenant_a, platform.workspace_a, "test.ok", {}, "iso",
            publisher=_noop_publisher,
        )  # fmt: skip
    outcome = await execute_job(
        job.job_id, platform.tenant_b, platform.workspace_b,
        session_factory=platform.sessions, redis=FakeValkey(), settings=Settings(),
        publisher=_noop_publisher,
    )  # fmt: skip
    assert outcome == "skipped"
    assert (await _job_row(platform, job.job_id)).status == "queued"


@pytest.mark.asyncio
async def test_job_success_retry_dead_letter_throttle_and_stop(platform: Platform) -> None:
    _register("test.ok", _ok)
    _register("test.boom", _boom, max_attempts=2)
    settings = Settings()

    async def run(job_id: UUID, redis: FakeValkey | None = None) -> str:
        return await execute_job(
            job_id, platform.tenant_a, platform.workspace_a,
            session_factory=platform.sessions, redis=redis or FakeValkey(), settings=settings,
            publisher=_noop_publisher,
        )  # fmt: skip

    async def enqueue(job_type: str, key: str, **kwargs):
        async with AsyncSession(platform.engine) as session:
            return await enqueue_job(
                session, platform.tenant_a, platform.workspace_a, job_type, {}, key,
                publisher=_noop_publisher, **kwargs,
            )  # fmt: skip

    async def make_due(job_id: UUID) -> None:
        async with platform.admin.begin() as connection:
            await connection.execute(
                text("UPDATE jobs SET next_run_at = now() WHERE id = :i"), {"i": job_id}
            )

    ok = await enqueue("test.ok", "ok")
    assert await run(ok.job_id) == "succeeded"
    assert (await _job_row(platform, ok.job_id)).status == "succeeded"

    boom = await enqueue("test.boom", "boom", max_attempts=2)
    assert await run(boom.job_id) == "retry"
    row = await _job_row(platform, boom.job_id)
    assert (row.status, row.attempts, row.last_error_code) == ("queued", 1, "upstream_unavailable")
    await make_due(boom.job_id)
    assert await run(boom.job_id) == "dead_lettered"
    assert (await _job_row(platform, boom.job_id)).status == "dead_lettered"

    busy = await enqueue("test.ok", "busy")
    assert await run(busy.job_id, FakeValkey(capacity=0)) == "throttled"
    row = await _job_row(platform, busy.job_id)
    assert (row.status, row.attempts, row.last_error_code) == ("queued", 0, "tenant_busy")

    stopped = await enqueue("test.ok", "stopped")
    async with AsyncSession(platform.engine) as session:
        await engage_stop(
            session, platform.admin_identity, platform.tenant_a, StopCapability.JOBS,
            "incident drill", "stop-1",
        )  # fmt: skip
    assert await run(stopped.job_id) == "stopped"
    assert (await _job_row(platform, stopped.job_id)).attempts == 0
    async with AsyncSession(platform.engine) as session:
        assert await release_stop(
            session, platform.admin_identity, platform.tenant_a, StopCapability.JOBS, "release-1"
        )
    await make_due(stopped.job_id)
    assert await run(stopped.job_id) == "succeeded"


@pytest.mark.asyncio
async def test_sweeper_republishes_stale_queued_jobs_across_tenants(platform: Platform) -> None:
    ids = []
    for tenant, workspace in (
        (platform.tenant_a, platform.workspace_a),
        (platform.tenant_b, platform.workspace_b),
    ):
        async with AsyncSession(platform.engine) as session:
            job = await enqueue_job(
                session, tenant, workspace, "test.ok", {}, "sweep", publisher=_noop_publisher
            )
            ids.append(job.job_id)
    async with platform.admin.begin() as connection:
        await connection.execute(
            text("UPDATE jobs SET updated_at = now() - interval '1 hour' WHERE id = ANY(:ids)"),
            {"ids": ids},
        )
    seen: list[UUID] = []

    async def recorder(job_id, tenant_id, workspace_id, **_):
        seen.append(job_id)

    count = await sweep_stale_jobs(platform.sessions, Settings(), publisher=recorder)
    assert count >= 2 and set(ids) <= set(seen)
    assert await sweep_stale_jobs(platform.sessions, Settings(), publisher=recorder) == 0


# --- emergency stops ---------------------------------------------------------------------


@pytest.mark.asyncio
async def test_emergency_stop_scoping_roles_and_platform_rows(platform: Platform) -> None:
    async with AsyncSession(platform.engine) as session:
        assert not await is_stopped(session, platform.tenant_b, StopCapability.AI)
        record = await engage_stop(
            session, platform.admin_identity, platform.tenant_a, StopCapability.AI, "drill", "e1"
        )
        again = await engage_stop(
            session, platform.admin_identity, platform.tenant_a, StopCapability.AI, "drill", "e1"
        )
        assert again.idempotent_replay and again.id == record.id
        assert await is_stopped(session, platform.tenant_a, StopCapability.AI)
        assert not await is_stopped(session, platform.tenant_a, StopCapability.PUBLISHING)
        assert not await is_stopped(session, platform.tenant_b, StopCapability.AI)
        with pytest.raises(AuthorizationDeniedError):
            await engage_stop(
                session, platform.viewer_identity, platform.tenant_a, StopCapability.ALL, "no", "e2"
            )
        with pytest.raises(AuthorizationDeniedError):
            await list_active_stops(session, platform.admin_identity, platform.tenant_b)
        with pytest.raises(AuthorizationDeniedError):
            await release_stop(
                session, platform.admin_identity, platform.tenant_b, StopCapability.AI, "e3"
            )

    # Platform-wide stop: written by the owner role, read by all tenants, never writable by runtime.
    async with platform.admin.begin() as connection:
        await connection.execute(
            text(
                "INSERT INTO emergency_stops (id, tenant_id, capability, reason) "
                "VALUES (:id, NULL, 'publishing', 'platform incident')"
            ),
            {"id": uuid4()},
        )
    async with AsyncSession(platform.engine) as session:
        assert await is_stopped(session, platform.tenant_a, StopCapability.PUBLISHING)
        assert await is_stopped(session, platform.tenant_b, StopCapability.PUBLISHING)
        scopes = {
            s.scope
            for s in await list_active_stops(session, platform.admin_identity, platform.tenant_a)
        }
        assert scopes == {"tenant", "platform"}
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, platform.tenant_a):
                await session.execute(
                    text(
                        "INSERT INTO emergency_stops (id, tenant_id, capability, reason) "
                        "VALUES (:id, NULL, 'all', 'forged')"
                    ),
                    {"id": uuid4()},
                )
    async with AsyncSession(platform.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, platform.tenant_a):
                await session.execute(
                    text("INSERT INTO emergency_stops (id, tenant_id, capability, reason) "
                         "VALUES (:id, :other, 'all', 'cross tenant')"),
                    {"id": uuid4(), "other": platform.tenant_b},
                )  # fmt: skip
    async with AsyncSession(platform.engine) as session:
        async with tenant_transaction(session, platform.tenant_a):
            updated = await session.execute(
                text("UPDATE emergency_stops SET active = false WHERE tenant_id IS NULL")
            )
            assert updated.rowcount == 0  # platform rows cannot be released by a tenant


# --- stored objects ----------------------------------------------------------------------


class StaticScanner:
    def __init__(self, status: ScanStatus) -> None:
        self.status = status

    async def scan(self, data: bytes) -> ScanVerdict:
        return ScanVerdict(
            self.status, "Test.Signature" if self.status is ScanStatus.INFECTED else None
        )


class _PresigningStorage(LocalFilesystemStorage):
    """Local bytes plus a fake presigner, to exercise the download-verification path."""

    async def presign_get(self, key: str, ttl_seconds: int) -> PresignedRequest:
        return PresignedRequest(f"https://store.invalid/{key}", "GET", {}, ttl_seconds)


@pytest.mark.asyncio
async def test_presigned_object_replacement_is_never_served(
    platform: Platform, tmp_path: Path
) -> None:
    import hashlib

    settings = Settings(storage_local_root=str(tmp_path), storage_max_object_bytes=100)
    assert settings.storage_presign_put_ttl_seconds < settings.storage_presign_ttl_seconds
    storage = _PresigningStorage(tmp_path)
    payload = b"hello object"
    ident = (platform.admin_identity, platform.tenant_a, platform.workspace_a)

    async def register(key: str, session: AsyncSession, **extra):
        return await register_object(
            session, *ident, settings=settings, storage=storage, content_type="text/plain",
            size_bytes=len(payload), display_name=None, idempotency_key=key, **extra,
        )  # fmt: skip

    async with AsyncSession(platform.engine) as session:
        with pytest.raises(ObjectError, match="invalid_checksum"):
            await register("sha-bad", session, expected_sha256="nothex")
        # Declared checksum that does not match the uploaded bytes is refused and bytes removed.
        wrong = await register("sha-wrong", session, expected_sha256="0" * 64)
        with pytest.raises(ObjectError, match="checksum_mismatch"):
            await upload_object_bytes(
                session, *ident, wrong.id, payload, settings=settings, storage=storage,
                scanner=StaticScanner(ScanStatus.CLEAN),
            )  # fmt: skip
        assert not await storage.exists(wrong.object_key)
        with pytest.raises(ObjectError, match="object_not_servable"):
            await presign_download(
                session, *ident, wrong.id, settings=settings, storage=storage
            )  # fmt: skip

        good = await register(
            "sha-good", session, expected_sha256=hashlib.sha256(payload).hexdigest()
        )
        await upload_object_bytes(
            session, *ident, good.id, payload, settings=settings, storage=storage,
            scanner=StaticScanner(ScanStatus.CLEAN),
        )  # fmt: skip
        ok = await presign_download(session, *ident, good.id, settings=settings, storage=storage)
        assert ok.method == "GET"

        # An overwrite through a still-valid presigned PUT after the scan is detected on download.
        await storage.put(good.object_key, b"HELLO OBJECT", "text/plain")
        with pytest.raises(ObjectError, match="checksum_mismatch"):
            await presign_download(session, *ident, good.id, settings=settings, storage=storage)
        await storage.put(good.object_key, payload + b"!", "text/plain")  # size change as well
        with pytest.raises(ObjectError, match="checksum_mismatch"):
            await presign_download(session, *ident, good.id, settings=settings, storage=storage)


@pytest.mark.asyncio
async def test_objects_are_unservable_until_clean_and_isolated(
    platform: Platform, tmp_path: Path
) -> None:
    settings = Settings(storage_local_root=str(tmp_path), storage_max_object_bytes=100)
    storage = LocalFilesystemStorage(tmp_path)
    payload = b"hello object"

    async def register(key: str, session: AsyncSession):
        return await register_object(
            session, platform.admin_identity, platform.tenant_a, platform.workspace_a,
            settings=settings, storage=storage, content_type="text/plain; charset=utf-8",
            size_bytes=len(payload), display_name="../../evil.txt", idempotency_key=key,
        )  # fmt: skip

    async with AsyncSession(platform.engine) as session:
        registered = await register("obj-1", session)
        assert registered.object_key.startswith(
            f"t/{platform.tenant_a}/w/{platform.workspace_a}/o/"
        )
        assert (await register("obj-1", session)).idempotent_replay
        with pytest.raises(ObjectError, match="content_type_not_allowed"):
            await register_object(
                session, platform.admin_identity, platform.tenant_a, platform.workspace_a,
                settings=settings, storage=storage, content_type="application/x-msdownload",
                size_bytes=5, display_name=None, idempotency_key="obj-bad",
            )  # fmt: skip
        with pytest.raises(ObjectError, match="object_not_servable"):
            await get_servable_object(
                session, platform.admin_identity, platform.tenant_a, platform.workspace_a,
                registered.id,
            )  # fmt: skip

        record = await upload_object_bytes(
            session, platform.admin_identity, platform.tenant_a, platform.workspace_a,
            registered.id, payload, settings=settings, storage=storage,
            scanner=StaticScanner(ScanStatus.CLEAN),
        )  # fmt: skip
        assert record.scan_status == "clean" and record.sha256
        # A scanned object is immutable and a viewer cannot upload at all.
        with pytest.raises(ObjectError, match="object_conflict"):
            await upload_object_bytes(
                session, platform.admin_identity, platform.tenant_a, platform.workspace_a,
                registered.id, payload, settings=settings, storage=storage,
                scanner=StaticScanner(ScanStatus.CLEAN),
            )  # fmt: skip
        with pytest.raises(AuthorizationDeniedError):
            await upload_object_bytes(
                session, platform.viewer_identity, platform.tenant_a, platform.workspace_a,
                registered.id, payload, settings=settings, storage=storage,
                scanner=StaticScanner(ScanStatus.CLEAN),
            )  # fmt: skip
        served = await get_servable_object(
            session, platform.admin_identity, platform.tenant_a, platform.workspace_a, registered.id
        )
        assert served.id == registered.id

        # Cross-tenant: tenant B cannot see the row; the user has no membership there.
        with pytest.raises(AuthorizationDeniedError):
            await get_servable_object(
                session, platform.admin_identity, platform.tenant_b, platform.workspace_b,
                registered.id,
            )  # fmt: skip
    assert await _count(platform, platform.tenant_b, "stored_objects") == 0

    async with AsyncSession(platform.engine) as session:
        infected = await register("obj-2", session)
        result = await upload_object_bytes(
            session, platform.admin_identity, platform.tenant_a, platform.workspace_a,
            infected.id, payload, settings=settings, storage=storage,
            scanner=StaticScanner(ScanStatus.INFECTED),
        )  # fmt: skip
        assert result.scan_status == "infected"
        assert not await storage.exists(infected.object_key)
        with pytest.raises(ObjectError, match="object_not_servable"):
            await get_servable_object(
                session, platform.admin_identity, platform.tenant_a, platform.workspace_a,
                infected.id,
            )  # fmt: skip

    async with AsyncSession(platform.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, platform.tenant_b, platform.workspace_b):
                await session.execute(
                    text(
                        "INSERT INTO stored_objects (id, tenant_id, workspace_id, object_key, "
                        "content_type, size_bytes, idempotency_key, created_by) VALUES "
                        "(:id, :t, :w, 'k', 'text/plain', 1, 'x', :u)"
                    ),
                    {
                        "id": uuid4(),
                        "t": platform.tenant_a,
                        "w": platform.workspace_a,
                        "u": platform.admin_user,
                    },
                )
