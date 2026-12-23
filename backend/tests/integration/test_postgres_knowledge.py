# ruff: noqa: S608 - table names in these tests come from a fixed parametrize list
"""Live-PostgreSQL tests for knowledge sources, ingestion, retrieval and cross-tenant denial.

Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set (CI sets them).
"""

import asyncio
import os
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID, uuid4

import httpx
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
from app.core.jobs import HANDLERS, JobContext, JobPermanentError
from app.core.tenancy import tenant_transaction
from app.knowledge import service
from app.knowledge.ingest import IngestDependencies, run_ingest
from app.knowledge.retrieval import has_embedding_column, retrieve, vector_literal

ADMIN_DATABASE_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_DATABASE_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL knowledge test URLs are not configured",
)

PAGES = {
    "/robots.txt": (404, "", "text/plain"),
    "/": (
        200,
        "<title>Acme</title><h1>Acme pricing</h1><p>Acme offers a free community plan.</p>"
        '<a href="/about">About</a>',
        "text/html",
    ),
    "/about": (200, "<h1>About</h1><p>Founded to help marketers ship campaigns.</p>", "text/html"),
}


@dataclass(frozen=True)
class World:
    engine: AsyncEngine
    admin: AsyncEngine
    tenant_a: UUID
    tenant_b: UUID
    workspace_a: UUID
    workspace_b: UUID
    product_a: UUID
    product_b: UUID
    owner: IdentityPrincipal
    viewer: IdentityPrincipal
    outsider: IdentityPrincipal
    owner_id: UUID

    @property
    def sessions(self) -> async_sessionmaker[AsyncSession]:
        return async_sessionmaker(self.engine, expire_on_commit=False)


@pytest_asyncio.fixture
async def world() -> AsyncIterator[World]:
    assert ADMIN_DATABASE_URL and APP_DATABASE_URL
    environment = os.environ.copy()
    environment["AURA_MIGRATION_DATABASE_URL"] = ADMIN_DATABASE_URL
    migration = await asyncio.create_subprocess_exec(  # noqa: S603
        sys.executable, "-m", "alembic", "-c", "alembic.ini", "upgrade", "head",
        cwd=Path(__file__).parents[2], env=environment,
    )  # fmt: skip
    if await migration.wait() != 0:
        raise RuntimeError("migration failed")

    admin = create_async_engine(ADMIN_DATABASE_URL)
    ta, tb, wa, wb, pa, pb = (uuid4() for _ in range(6))
    owner_id, viewer_id, outsider_id = uuid4(), uuid4(), uuid4()
    suffix = uuid4().hex[:8]
    issuer = "https://identity.example.test/realms/aura"
    people = {
        uid: IdentityPrincipal(subject=f"{name}-{suffix}", issuer=issuer, audience="aura-api")
        for uid, name in ((owner_id, "kn-owner"), (viewer_id, "kn-viewer"), (outsider_id, "kn-out"))
    }
    async with admin.begin() as c:
        await c.execute(
            text(
                "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = "
                "'aura_test_app') THEN CREATE ROLE aura_test_app LOGIN PASSWORD 'aura-test' "
                "NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; "
                "END IF; END $$"
            )
        )
        await c.execute(text("GRANT aura_runtime TO aura_test_app"))
        for uid, ident in people.items():
            await c.execute(
                text(
                    "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                    "email_normalized, display_name) VALUES (:id, :i, :s, :e, 'U')"
                ),
                {"id": uid, "i": ident.issuer, "s": ident.subject, "e": f"{uid}@example.test"},
            )
        await c.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES (:a, :sa, 'KA'), (:b, :sb, 'KB')"
            ),
            {"a": ta, "b": tb, "sa": f"ka-{suffix}", "sb": f"kb-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES "
                "(:wa, :a, 'main', 'A'), (:wb, :b, 'main', 'B')"
            ),
            {"wa": wa, "wb": wb, "a": ta, "b": tb},
        )
        for tenant, workspace, product in ((ta, wa, pa), (tb, wb, pb)):
            await c.execute(
                text(
                    "INSERT INTO products (id, tenant_id, workspace_id, slug, name, status, "
                    "version, idempotency_key) VALUES (:id, :t, :w, 'acme', 'Acme', 'active', "
                    "1, :k)"
                ),
                {"id": product, "t": tenant, "w": workspace, "k": f"p-{product}"},
            )
        for uid, role in ((owner_id, "owner"), (viewer_id, "viewer")):
            await c.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role)"
                    " VALUES (:id, :t, :w, :u, 'active', :r)"
                ),
                {"id": uuid4(), "t": ta, "w": wa, "u": uid, "r": role},
            )
        plan_id, version_id = uuid4(), uuid4()
        await c.execute(
            text("INSERT INTO plans (id, code, name) VALUES (:id, :c, 'P')"),
            {"id": plan_id, "c": f"kn-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO plan_versions (id, plan_id, version, status) "
                "VALUES (:id, :p, 1, 'active')"
            ),
            {"id": version_id, "p": plan_id},
        )
        await c.execute(
            text(
                "INSERT INTO entitlement_definitions (key, unit, description) VALUES "
                "('knowledge.sources.count', 'source', 'Sources') ON CONFLICT DO NOTHING"
            )
        )
        await c.execute(
            text(
                "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, enabled, "
                "limit_mode, limit_value) VALUES (:v, 'knowledge.sources.count', true, "
                "'finite', 2)"
            ),
            {"v": version_id},
        )
        for tenant in (ta, tb):
            await c.execute(
                text(
                    "INSERT INTO subscriptions (id, tenant_id, plan_version_id, status, "
                    "current_period_start, current_period_end) VALUES (:id, :t, :v, 'active', "
                    "now() - interval '1 day', now() + interval '1 day')"
                ),
                {"id": uuid4(), "t": tenant, "v": version_id},
            )
    engine = create_async_engine(APP_DATABASE_URL, pool_size=4, max_overflow=0)
    yield World(
        engine, admin, ta, tb, wa, wb, pa, pb, people[owner_id], people[viewer_id],
        people[outsider_id], owner_id,
    )  # fmt: skip
    async with admin.begin() as c:
        await c.execute(text("DELETE FROM organizations WHERE id IN (:a, :b)"), {"a": ta, "b": tb})
    await engine.dispose()
    await admin.dispose()


def _settings() -> Settings:
    return Settings(knowledge_fetch_delay_seconds=0)


async def _create(world: World, key: str, **fields):
    defaults = dict(uri=None, title=None, inline_text=None, object_id=None, max_pages=None)
    async with AsyncSession(world.engine) as session:
        return await service.create_source(
            session, world.owner, world.tenant_a, world.workspace_a, world.product_a,
            settings=_settings(), idempotency_key=key, **{**defaults, **fields},
        )  # fmt: skip


def _deps(world: World, dns: dict[str, list[str]] | None = None, pages=None) -> IngestDependencies:
    table = pages or PAGES

    def handler(request: httpx.Request) -> httpx.Response:
        status, body, kind = table.get(request.url.path, (404, "", "text/plain"))
        return httpx.Response(status, text=body, headers={"content-type": kind})

    async def resolver(host: str, port: int) -> list[str]:
        return (dns or {}).get(host, ["93.184.216.34"])

    @asynccontextmanager
    async def no_runtime():
        yield None

    return IngestDependencies(
        settings=_settings(),
        web_client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)),
        github_client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)),
        storage_factory=lambda: None,  # type: ignore[arg-type,return-value]
        runtime_factory=no_runtime,
        resolver=resolver,
        sleep=_instant,
    )


async def _instant(_: float) -> None:
    return None


async def _ingest(world: World, source_id: UUID, version: int = 1, deps=None, attempt: int = 1):
    context = JobContext(
        uuid4(), world.tenant_a, world.workspace_a, "knowledge.ingest", 1,
        {"source_id": str(source_id), "version": version}, attempt, world.sessions,
    )  # fmt: skip
    return await run_ingest(context, deps or _deps(world))


async def _rows(world: World, tenant: UUID, workspace: UUID, sql: str, **params):
    async with AsyncSession(world.engine) as session:
        async with tenant_transaction(session, tenant, workspace):
            return (await session.execute(text(sql), params)).all()


@pytest.mark.asyncio
async def test_job_handler_is_registered() -> None:
    import app.worker.handlers  # noqa: F401

    assert "knowledge.ingest" in HANDLERS


@pytest.mark.asyncio
async def test_text_source_ingest_retrieval_and_idempotency(world: World) -> None:
    created = await _create(
        world, "k-text", kind="text", inline_text="# Pricing\n\nThe community plan is free forever."
    )
    replay = await _create(
        world, "k-text", kind="text", inline_text="# Pricing\n\nThe community plan is free forever."
    )
    assert replay.id == created.id and replay.idempotent_replay
    with pytest.raises(service.KnowledgeError) as conflict:
        await _create(world, "k-text", kind="text", inline_text="different")
    assert conflict.value.status == 409

    stats = await _ingest(world, created.id)
    assert stats is not None and stats.chunks == 1
    async with AsyncSession(world.engine) as session:
        hits = await retrieve(
            session, world.tenant_a, world.workspace_a, world.product_a, "is the plan free?", 5
        )
    assert hits and "community plan" in hits[0].text and hits[0].source_id == created.id

    listing = None
    async with AsyncSession(world.engine) as session:
        listing = await service.list_sources(
            session, world.viewer, world.tenant_a, world.workspace_a, world.product_a
        )
    assert listing[0]["status"] == "ready" and listing[0]["chunk_count"] == 1
    assert listing[0]["document_count"] == 1


@pytest.mark.asyncio
async def test_quota_is_enforced_and_audited(world: World) -> None:
    await _create(world, "q1", kind="text", inline_text="one")
    await _create(world, "q2", kind="text", inline_text="two")
    from app.core.entitlements import EntitlementDeniedError

    with pytest.raises(EntitlementDeniedError):
        await _create(world, "q3", kind="text", inline_text="three")
    audits = await _rows(
        world, world.tenant_a, world.workspace_a,
        "SELECT action FROM audit_events WHERE action = 'knowledge.source.created'",
    )  # fmt: skip
    assert len(audits) == 2


@pytest.mark.asyncio
async def test_url_crawl_refresh_replaces_revision_and_delete_cascades(world: World) -> None:
    created = await _create(world, "k-url", kind="url", uri="https://acme.test/", max_pages=5)
    stats = await _ingest(world, created.id)
    assert stats is not None and stats.documents == 2
    revisions = await _rows(
        world, world.tenant_a, world.workspace_a,
        "SELECT revision FROM knowledge_documents WHERE source_id = :s", s=created.id,
    )  # fmt: skip
    assert {r.revision for r in revisions} == {1}

    refreshed = await service.refresh_source(
        AsyncSession(world.engine), world.owner, world.tenant_a, world.workspace_a,
        world.product_a, created.id, idempotency_key="refresh-1",
    )  # fmt: skip
    assert refreshed.status == "queued"
    changed = {
        **PAGES,
        "/about": (200, "<h1>About</h1><p>Totally new about text.</p>", "text/html"),
    }
    stats = await _ingest(world, created.id, version=2, deps=_deps(world, pages=changed))
    assert stats is not None and stats.unchanged == 1  # the home page is unchanged
    rows = await _rows(
        world, world.tenant_a, world.workspace_a,
        "SELECT d.uri, d.revision, count(c.id) AS n FROM knowledge_documents d "
        "LEFT JOIN knowledge_chunks c ON c.document_id = d.id WHERE d.source_id = :s "
        "GROUP BY d.uri, d.revision", s=created.id,
    )  # fmt: skip
    by_uri = {r.uri: r for r in rows}
    assert (
        by_uri["https://acme.test/about"].revision == 2
        and by_uri["https://acme.test/"].revision == 1
    )
    assert all(r.n >= 1 for r in rows)

    async with AsyncSession(world.engine) as session:
        await service.delete_source(
            session, world.owner, world.tenant_a, world.workspace_a, world.product_a,
            created.id, idempotency_key="del-1",
        )  # fmt: skip
    for table in ("knowledge_sources", "knowledge_documents", "knowledge_chunks"):
        left = await _rows(world, world.tenant_a, world.workspace_a, f"SELECT 1 FROM {table}")  # noqa: S608
        assert not left


@pytest.mark.asyncio
async def test_private_targets_fail_closed_and_are_recorded(world: World) -> None:
    with pytest.raises(service.KnowledgeError) as literal:
        await _create(world, "k-meta", kind="url", uri="http://169.254.169.254/latest")
    assert literal.value.code == "ssrf_blocked"

    created = await _create(world, "k-rebind", kind="url", uri="https://rebind.test/")
    with pytest.raises(JobPermanentError):
        await _ingest(world, created.id, deps=_deps(world, dns={"rebind.test": ["10.0.0.7"]}))
    row = (
        await _rows(
            world,
            world.tenant_a,
            world.workspace_a,
            "SELECT status, error_code FROM knowledge_sources WHERE id = :i",
            i=created.id,
        )  # fmt: skip
    )[0]
    assert (row.status, row.error_code) == ("failed", "ssrf_blocked")


@pytest.mark.asyncio
async def test_stale_job_versions_are_ignored(world: World) -> None:
    created = await _create(world, "k-stale", kind="text", inline_text="hello world")
    assert await _ingest(world, created.id, version=99) is None


# --- cross-tenant and role denial --------------------------------------------------------


@pytest.mark.asyncio
async def test_api_layer_denies_other_tenants_roles_and_unknown_members(world: World) -> None:
    created = await _create(world, "k-iso", kind="text", inline_text="private roadmap secrets")
    await _ingest(world, created.id)

    async def call(identity, tenant, workspace, product, action):
        async with AsyncSession(world.engine) as session:
            return await action(session, identity, tenant, workspace, product)

    # An outsider and the tenant-A owner addressing tenant B are denied everywhere.
    for who, tenant, workspace, product in (
        (world.outsider, world.tenant_a, world.workspace_a, world.product_a),
        (world.owner, world.tenant_b, world.workspace_b, world.product_b),
        (world.owner, world.tenant_b, world.workspace_a, world.product_a),
    ):
        with pytest.raises(AuthorizationDeniedError):
            await call(who, tenant, workspace, product, service.list_sources)
        with pytest.raises(AuthorizationDeniedError):
            await call(
                who, tenant, workspace, product,
                lambda s, i, t, w, p: service.search(s, i, t, w, p, "roadmap", 5),
            )  # fmt: skip
        with pytest.raises(AuthorizationDeniedError):
            await call(
                who, tenant, workspace, product,
                lambda s, i, t, w, p: service.delete_source(
                    s, i, t, w, p, created.id, idempotency_key="x"
                ),
            )  # fmt: skip
        with pytest.raises(AuthorizationDeniedError):
            await call(
                who, tenant, workspace, product,
                lambda s, i, t, w, p: service.refresh_source(
                    s, i, t, w, p, created.id, idempotency_key="x"
                ),
            )  # fmt: skip

    # A viewer can read but not write.
    hits = await call(
        world.viewer, world.tenant_a, world.workspace_a, world.product_a,
        lambda s, i, t, w, p: service.search(s, i, t, w, p, "roadmap", 5),
    )  # fmt: skip
    assert hits
    with pytest.raises(AuthorizationDeniedError):
        await call(
            world.viewer, world.tenant_a, world.workspace_a, world.product_a,
            lambda s, i, t, w, p: service.create_source(
                s, i, t, w, p, settings=_settings(), kind="text", uri=None, title=None,
                inline_text="x", object_id=None, max_pages=None, idempotency_key="viewer",
            ),
        )  # fmt: skip

    # Tenant B's own member context never sees tenant A's product knowledge.
    async with AsyncSession(world.engine) as session:
        assert not await retrieve(
            session, world.tenant_b, world.workspace_b, world.product_a, "roadmap", 5
        )
        assert not await retrieve(
            session, world.tenant_b, world.workspace_b, world.product_b, "roadmap", 5
        )
    # The source id of tenant A is a 404 under tenant A's own scope with the wrong product.
    async with AsyncSession(world.engine) as session:
        with pytest.raises(service.KnowledgeError) as missing:
            await service.delete_source(
                session, world.owner, world.tenant_a, world.workspace_a, uuid4(),
                created.id, idempotency_key="wrong-product",
            )  # fmt: skip
        assert missing.value.status == 404


@pytest.mark.asyncio
@pytest.mark.parametrize("table", ["knowledge_sources", "knowledge_documents", "knowledge_chunks"])
async def test_rls_denies_cross_tenant_reads_and_writes_on_every_table(
    world: World, table: str
) -> None:
    created = await _create(world, f"rls-{table}", kind="text", inline_text="row level security")
    await _ingest(world, created.id)

    # Reads: tenant B sees nothing, tenant A sees its rows.
    assert not await _rows(world, world.tenant_b, world.workspace_b, f"SELECT 1 FROM {table}")  # noqa: S608
    assert await _rows(world, world.tenant_a, world.workspace_a, f"SELECT 1 FROM {table}")  # noqa: S608

    # Writes: B cannot update or delete A's rows, and cannot insert rows claiming A's tenant.
    async with AsyncSession(world.engine) as session:
        async with tenant_transaction(session, world.tenant_b, world.workspace_b):
            deleted = await session.execute(
                text(f"DELETE FROM {table} WHERE tenant_id = :t"), {"t": world.tenant_a}
            )  # noqa: S608
            assert deleted.rowcount == 0
    async with AsyncSession(world.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, world.tenant_b, world.workspace_b):
                await session.execute(
                    text(
                        "INSERT INTO knowledge_sources (id, tenant_id, workspace_id, "
                        "product_id, kind, idempotency_key, created_by, updated_by) VALUES "
                        "(:id, :t, :w, :p, 'text', 'x', :u, :u)"
                    ),
                    {"id": uuid4(), "t": world.tenant_a, "w": world.workspace_a,
                     "p": world.product_a, "u": world.owner_id},
                )  # fmt: skip
    assert await _rows(world, world.tenant_a, world.workspace_a, f"SELECT 1 FROM {table}")  # noqa: S608


@pytest.mark.asyncio
async def test_composite_foreign_keys_block_cross_scope_references(world: World) -> None:
    created = await _create(world, "k-fk", kind="text", inline_text="foreign keys")
    async with world.admin.begin() as connection:
        with pytest.raises(DBAPIError):
            await connection.execute(
                text(
                    "INSERT INTO knowledge_documents (id, tenant_id, workspace_id, source_id, "
                    "uri, content_hash, extractor_version) VALUES (:id, :t, :w, :s, 'u', 'h', 'v')"
                ),
                {"id": uuid4(), "t": world.tenant_b, "w": world.workspace_b, "s": created.id},
            )


@pytest.mark.asyncio
async def test_hybrid_retrieval_uses_embeddings_when_pgvector_exists(world: World) -> None:
    async with AsyncSession(world.engine) as session:
        async with tenant_transaction(session, world.tenant_a, world.workspace_a):
            ready = await has_embedding_column(session)
    if not ready:
        pytest.skip("pgvector is not installed; retrieval is full-text only")

    from app.gateway.connectors.fake import _hashed_vector

    created = await _create(world, "k-vec", kind="text", inline_text="seed")
    await _ingest(world, created.id)
    texts = ["alpha unrelated gardening notes", "pricing tiers for the enterprise plan"]
    async with world.admin.begin() as c:
        document = (
            await c.execute(
                text("SELECT id FROM knowledge_documents WHERE source_id = :s"), {"s": created.id}
            )
        ).scalar_one()
        await c.execute(
            text("DELETE FROM knowledge_chunks WHERE document_id = :d"), {"d": document}
        )
        for ordinal, body in enumerate(texts):
            await c.execute(
                text(
                    "INSERT INTO knowledge_chunks (id, tenant_id, workspace_id, product_id, "
                    "source_id, document_id, ordinal, text, token_estimate, embedding) VALUES "
                    "(:id, :t, :w, :p, :s, :d, :o, :text, 5, CAST(CAST(:e AS text) AS vector))"
                ),
                {"id": uuid4(), "t": world.tenant_a, "w": world.workspace_a,
                 "p": world.product_a, "s": created.id, "d": document, "o": ordinal,
                 "text": body, "e": vector_literal(_hashed_vector(body))},
            )  # fmt: skip

    async def embedder(query: str):
        return list(_hashed_vector(query))

    async with AsyncSession(world.engine) as session:
        hits = await retrieve(
            session, world.tenant_a, world.workspace_a, world.product_a,
            "enterprise pricing", 2, embedder=embedder,
        )  # fmt: skip
    assert hits and "pricing tiers" in hits[0].text
