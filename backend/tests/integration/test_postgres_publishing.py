"""Live-PostgreSQL tests for the secret store, channels, publications and metrics.

Covers cross-tenant denial for every new table and for the service/API-facing functions.
Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set (CI sets them).
"""

import asyncio
import json
import os
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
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
from app.core.jobs import JobContext, JobRetryableError
from app.core.secrets import LocalKeyWrapper, SecretStore, SecretStoreError, rewrap_all
from app.core.tenancy import tenant_transaction
from app.publishing import executor, service
from app.publishing.content import ContentNotPublishableError, PublishableContent
from app.publishing.service import PublishingDeps, PublishingError

ADMIN_DATABASE_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_DATABASE_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL publishing test URLs are not configured",
)

APP_PASSWORD = "abcd-efgh-ijkl-mnop"  # noqa: S105 - fake test credential
RLS_TABLES = (
    "encrypted_secrets",
    "channel_connections",
    "mastodon_apps",
    "publications",
    "metric_observations",
)


class FakeValkey:
    def __init__(self) -> None:
        self.data: dict[str, str] = {}
        self.ttls: dict[str, int] = {}

    async def set(self, key, value, nx=False, ex=None):
        if nx and key in self.data:
            return None
        self.data[key] = value
        if ex:
            self.ttls[key] = ex
        return True

    async def getdel(self, key):
        return self.data.pop(key, None)

    async def delete(self, key):
        self.data.pop(key, None)

    async def incr(self, key):
        self.data[key] = str(int(self.data.get(key, "0")) + 1)
        return int(self.data[key])

    async def expire(self, key, seconds):
        self.ttls[key] = seconds

    async def ttl(self, key):
        return self.ttls.get(key, -2) if key in self.data else -2


# Shared across tests: rewrap_all rotates every row in the database, including rows that earlier
# tests left behind, so all tests must wrap with the same key set.
TEST_KEYS = {"k1": b"\x01" * 32, "k2": b"\x02" * 32}  # fixed: test DBs outlive a single run


class FakeContent:
    def __init__(self) -> None:
        self.items: dict[UUID, PublishableContent] = {}
        self.scheduled: list[UUID] = []
        self.published: list[UUID] = []

    def add(self, asset_id: UUID, body: str, items: list[str] | None = None) -> PublishableContent:
        content = PublishableContent(asset_id, uuid4(), "social", "post", body, items or [])
        self.items[asset_id] = content
        return content

    async def get_publishable_version(self, session, tenant_id, workspace_id, asset_id):
        if asset_id not in self.items:
            raise ContentNotPublishableError
        return self.items[asset_id]

    async def mark_scheduled(
        self,
        session,
        tenant_id,
        workspace_id,
        asset_id,
        version_id,
        *,
        actor_user_id,
        idempotency_key,
    ):
        self.scheduled.append(asset_id)

    async def mark_published(
        self,
        session,
        tenant_id,
        workspace_id,
        asset_id,
        version_id,
        *,
        actor_user_id,
        idempotency_key,
    ):
        self.published.append(asset_id)


@dataclass
class Bsky:
    """Mock Bluesky PDS recording every request."""

    calls: list[tuple[str, dict]] = field(default_factory=list)
    status: dict[str, int] = field(default_factory=dict)
    counter: int = 0

    def handler(self, request: httpx.Request) -> httpx.Response:
        # XRPC methods are NSIDs such as com.atproto.server.createSession.
        name = request.url.path.rsplit("/", 1)[-1].rsplit(".", 1)[-1]
        body = json.loads(request.content) if request.content else {}
        self.calls.append((name, body))
        if name in self.status:
            return httpx.Response(self.status[name], json={"error": "x"})
        if name in ("createSession", "refreshSession"):
            return httpx.Response(
                200,
                json={
                    "accessJwt": "access",
                    "refreshJwt": f"refresh-{len(self.calls)}",
                    "did": "did:plc:alice",
                    "handle": "alice.bsky.social",
                },
            )
        if name == "createRecord":
            self.counter += 1
            return httpx.Response(
                200,
                json={"uri": f"at://did:plc:alice/app.bsky.feed.post/r{self.counter}", "cid": "c"},
            )
        if name == "getPosts":
            return httpx.Response(
                200, json={"posts": [{"likeCount": 4, "repostCount": 2, "replyCount": 1}]}
            )
        return httpx.Response(200, json={})


@dataclass(frozen=True)
class World:
    engine: AsyncEngine
    admin: AsyncEngine
    tenant_a: UUID
    tenant_b: UUID
    workspace_a: UUID
    workspace_b: UUID
    owner_a: IdentityPrincipal
    viewer_a: IdentityPrincipal
    owner_b: IdentityPrincipal
    owner_a_id: UUID

    @property
    def sessions(self) -> async_sessionmaker[AsyncSession]:
        return async_sessionmaker(self.engine, expire_on_commit=False)


def _identity(name: str, suffix: str) -> IdentityPrincipal:
    return IdentityPrincipal(
        subject=f"{name}-{suffix}",
        issuer="https://identity.example.test/realms/aura",
        audience="aura-api",
    )


@pytest_asyncio.fixture
async def world() -> AsyncIterator[World]:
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
    suffix = uuid4().hex[:8]
    ta, tb, wa, wb = uuid4(), uuid4(), uuid4(), uuid4()
    users = {"owner_a": uuid4(), "viewer_a": uuid4(), "owner_b": uuid4()}
    idents = {key: _identity(key, suffix) for key in users}
    async with admin.begin() as c:
        await c.execute(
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
        await c.execute(text("GRANT aura_runtime TO aura_test_app"))
        await c.execute(text("DELETE FROM emergency_stops WHERE tenant_id IS NULL"))
        for key, uid in users.items():
            await c.execute(
                text(
                    "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                    "email_normalized, display_name) VALUES (:id, :i, :s, :e, 'U')"
                ),
                {
                    "id": uid,
                    "i": idents[key].issuer,
                    "s": idents[key].subject,
                    "e": f"{uid}@example.test",
                },
            )
        await c.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES (:a, :sa, 'A'), (:b, :sb, 'B')"
            ),
            {"a": ta, "b": tb, "sa": f"pub-a-{suffix}", "sb": f"pub-b-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES "
                "(:wa, :a, 'main', 'A'), (:wb, :b, 'main', 'B')"
            ),
            {"wa": wa, "wb": wb, "a": ta, "b": tb},
        )
        for key, tenant, workspace, role in (
            ("owner_a", ta, wa, "owner"),
            ("viewer_a", ta, wa, "viewer"),
            ("owner_b", tb, wb, "owner"),
        ):
            await c.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :t, :w, :u, 'active', :r)"
                ),
                {"id": uuid4(), "t": tenant, "w": workspace, "u": users[key], "r": role},
            )
        plan, version = uuid4(), uuid4()
        await c.execute(
            text("INSERT INTO plans (id, code, name) VALUES (:id, :c, 'P')"),
            {"id": plan, "c": f"pub-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO plan_versions (id, plan_id, version, status) "
                "VALUES (:id, :p, 1, 'active')"
            ),
            {"id": version, "p": plan},
        )
        await c.execute(
            text(
                "INSERT INTO entitlement_definitions (key, unit, description) VALUES "
                "('publications.monthly', 'publication', 'Publications') ON CONFLICT DO NOTHING"
            )
        )
        await c.execute(
            text(
                "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, enabled, "
                "limit_mode, limit_value) VALUES (:v, 'publications.monthly', true, 'finite', 2)"
            ),
            {"v": version},
        )
        for tenant in (ta, tb):
            await c.execute(
                text(
                    "INSERT INTO subscriptions (id, tenant_id, plan_version_id, status, "
                    "current_period_start, current_period_end) VALUES (:id, :t, :v, 'active', "
                    "now() - interval '1 day', now() + interval '1 day')"
                ),
                {"id": uuid4(), "t": tenant, "v": version},
            )
    engine = create_async_engine(APP_DATABASE_URL, pool_size=4, max_overflow=0)
    yield World(
        engine, admin, ta, tb, wa, wb,
        idents["owner_a"], idents["viewer_a"], idents["owner_b"], users["owner_a"],
    )  # fmt: skip
    async with admin.begin() as c:
        await c.execute(text("DELETE FROM emergency_stops WHERE tenant_id IS NULL"))
    await engine.dispose()
    await admin.dispose()


def make_deps(world: World, bsky: Bsky, content: FakeContent, **settings: object) -> PublishingDeps:
    async def resolver(_host: str) -> list[str]:
        return ["93.184.216.34"]

    hints: list[tuple] = []

    async def publisher(*args, **kwargs) -> None:
        hints.append((args, kwargs))

    deps = PublishingDeps(
        store=SecretStore(LocalKeyWrapper(TEST_KEYS, "k1")),
        http=httpx.AsyncClient(transport=httpx.MockTransport(bsky.handler)),
        redis=FakeValkey(),  # type: ignore[arg-type]
        settings=Settings(_env_file=None, **settings),
        content=content,  # type: ignore[arg-type]
        resolver=resolver,
        session_factory=world.sessions,
        publisher=publisher,
    )
    deps.hints = hints  # type: ignore[attr-defined]
    return deps


async def connect(world: World, deps: PublishingDeps) -> service.ChannelView:
    async with world.sessions() as s:
        return await service.connect_bluesky(
            s, deps, world.owner_a, world.tenant_a, world.workspace_a,
            "alice.bsky.social", APP_PASSWORD, None, f"connect-{uuid4()}",
        )  # fmt: skip


async def schedule(
    world: World, deps: PublishingDeps, channel: UUID, asset: UUID, when: datetime | None = None
) -> service.PublicationView:
    async with world.sessions() as s:
        view, _ = await service.create_publication(
            s, deps, world.owner_a, world.tenant_a, world.workspace_a,
            asset, channel, when, f"sched-{uuid4()}",
        )  # fmt: skip
    return view


def job_context(
    world: World, publication_id: UUID, job_type: str = "publish.execute"
) -> JobContext:
    return JobContext(
        uuid4(), world.tenant_a, world.workspace_a, job_type, 1,
        {"publication_id": str(publication_id)}, 1, world.sessions,
    )  # fmt: skip


async def row(world: World, sql: str, **params: object):
    """Read as the restricted runtime role inside tenant A (RLS applies even to assertions)."""
    async with world.sessions() as s, tenant_transaction(s, world.tenant_a, world.workspace_a):
        return (await s.execute(text(sql), params)).all()


# ---------------------------------------------------------------- secret store


@pytest.mark.asyncio
async def test_secret_store_is_tenant_isolated_and_rotatable(world: World) -> None:
    deps = make_deps(world, Bsky(), FakeContent())
    store = deps.store
    async with world.sessions() as s, tenant_transaction(s, world.tenant_a, world.workspace_a):
        secret_id = await store.put_secret(s, world.tenant_a, world.workspace_a, "demo", "s3cret")
    async with world.sessions() as s, tenant_transaction(s, world.tenant_a, world.workspace_a):
        assert await store.get_secret(s, world.tenant_a, secret_id, "demo") == b"s3cret"
        with pytest.raises(SecretStoreError):
            await store.get_secret(s, world.tenant_a, secret_id, "wrong-purpose")
    async with world.sessions() as s, tenant_transaction(s, world.tenant_b, world.workspace_b):
        with pytest.raises(SecretStoreError):
            await store.get_secret(s, world.tenant_b, secret_id, "demo")
        assert (await s.execute(text("SELECT count(*) FROM encrypted_secrets"))).scalar_one() == 0
        gone = await s.execute(
            text("DELETE FROM encrypted_secrets WHERE id = :id"), {"id": secret_id}
        )
        assert gone.rowcount == 0
    stored = await row(
        world, "SELECT ciphertext, wrapped_dek FROM encrypted_secrets WHERE id = :i", i=secret_id
    )
    assert b"s3cret" not in bytes(stored[0].ciphertext) + bytes(stored[0].wrapped_dek)

    store.wrapper._active = "k2"  # type: ignore[attr-defined]  # rotate the active key
    async with AsyncSession(world.admin) as admin_session, admin_session.begin():
        assert await rewrap_all(admin_session, store, "k2") >= 1
    assert (await row(world, "SELECT key_id FROM encrypted_secrets WHERE id = :i", i=secret_id))[
        0
    ].key_id == "k2"
    async with world.sessions() as s, tenant_transaction(s, world.tenant_a, world.workspace_a):
        assert await store.get_secret(s, world.tenant_a, secret_id, "demo") == b"s3cret"


# ---------------------------------------------------------------- channels


@pytest.mark.asyncio
async def test_bluesky_connect_stores_no_app_password_and_enforces_roles(world: World) -> None:
    bsky = Bsky()
    deps = make_deps(world, bsky, FakeContent())
    async with world.sessions() as s:
        with pytest.raises(AuthorizationDeniedError):  # viewer lacks channel:manage
            await service.connect_bluesky(
                s, deps, world.viewer_a, world.tenant_a, world.workspace_a,
                "alice.bsky.social", APP_PASSWORD, None, "k-viewer",
            )  # fmt: skip
        with pytest.raises(AuthorizationDeniedError):  # tenant B owner, tenant A scope
            await service.connect_bluesky(
                s, deps, world.owner_b, world.tenant_a, world.workspace_a,
                "alice.bsky.social", APP_PASSWORD, None, "k-b",
            )  # fmt: skip
    view = await connect(world, deps)
    assert view.provider == "bluesky" and view.status == "active"

    dump = await row(
        world,
        "SELECT to_jsonb(c)::text AS j FROM channel_connections c UNION ALL "
        "SELECT to_jsonb(e)::text FROM encrypted_secrets e UNION ALL "
        "SELECT to_jsonb(a)::text FROM audit_events a",
    )
    assert APP_PASSWORD not in "".join(r.j for r in dump)
    assert "refresh-" not in "".join(r.j for r in dump)  # token only inside ciphertext
    assert await row(world, "SELECT 1 FROM audit_events WHERE action = 'channel.bluesky.connected'")

    async with world.sessions() as s:
        assert [
            c.id
            for c in await service.list_channels(
                s, world.owner_a, world.tenant_a, world.workspace_a
            )
        ] == [view.id]
        for identity, t, w in (
            (world.owner_b, world.tenant_a, world.workspace_a),
            (world.owner_a, world.tenant_b, world.workspace_b),
        ):
            with pytest.raises(AuthorizationDeniedError):
                await service.list_channels(s, identity, t, w)
        with pytest.raises(AuthorizationDeniedError):
            await service.delete_channel(
                s, deps, world.owner_b, world.tenant_a, world.workspace_a, view.id, "del-b"
            )
        with pytest.raises(PublishingError) as info:  # B's own scope cannot see A's channel
            await service.delete_channel(
                s, deps, world.owner_b, world.tenant_b, world.workspace_b, view.id, "del-b2"
            )
        assert info.value.status == 404

        await service.delete_channel(
            s, deps, world.owner_a, world.tenant_a, world.workspace_a, view.id, "del-a"
        )
    assert ("deleteSession", {}) in [(n, {}) for n, _ in bsky.calls if n == "deleteSession"]
    assert not await row(
        world, "SELECT 1 FROM encrypted_secrets WHERE tenant_id = :t", t=world.tenant_a
    )
    async with world.sessions() as s:
        assert (
            await service.list_channels(s, world.owner_a, world.tenant_a, world.workspace_a) == []
        )


@pytest.mark.asyncio
async def test_mastodon_connect_registers_app_and_binds_state(world: World) -> None:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.path)
        if request.url.path == "/api/v1/apps":
            return httpx.Response(200, json={"client_id": "cid", "client_secret": "csec"})
        if request.url.path == "/oauth/token":
            return httpx.Response(200, json={"access_token": "mtok"})
        if request.url.path == "/api/v1/accounts/verify_credentials":
            return httpx.Response(200, json={"id": "42", "acct": "bob", "display_name": "Bob"})
        return httpx.Response(200, json={})

    deps = make_deps(world, Bsky(), FakeContent())
    deps.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    async with world.sessions() as s:
        with pytest.raises(PublishingError):  # SSRF guard
            await service.start_mastodon_connect(
                s, deps, world.owner_a, world.tenant_a, world.workspace_a, "https://127.0.0.1", "k0"
            )
        with pytest.raises(AuthorizationDeniedError):
            await service.start_mastodon_connect(
                s,
                deps,
                world.viewer_a,
                world.tenant_a,
                world.workspace_a,
                "https://m.example",
                "k1",
            )
        url, binder = await service.start_mastodon_connect(
            s, deps, world.owner_a, world.tenant_a, world.workspace_a, "https://m.example", "k2"
        )
        state = httpx.URL(url).params["state"]
        assert httpx.URL(url).params["code_challenge_method"] == "S256"
        with pytest.raises(PublishingError):  # unknown state
            await service.complete_mastodon_connect(s, deps, "code", "bogus", binder)
        # Login-CSRF: a victim browser without the initiating browser's binder is refused,
        # and the attacker-started state is burned.
        for i, bad in enumerate((None, "", "attacker-guess", binder)):
            url2, binder2 = await service.start_mastodon_connect(
                s,
                deps,
                world.owner_a,
                world.tenant_a,
                world.workspace_a,
                "https://m.example",
                f"k3{i}",
            )
            state2 = httpx.URL(url2).params["state"]
            with pytest.raises(PublishingError) as err:
                await service.complete_mastodon_connect(s, deps, "code", state2, bad)
            assert err.value.code == "invalid_state"
            with pytest.raises(PublishingError):  # state was consumed by the failed attempt
                await service.complete_mastodon_connect(s, deps, "code", state2, binder2)
        view = await service.complete_mastodon_connect(s, deps, "code", state, binder)
        with pytest.raises(PublishingError):  # single use
            await service.complete_mastodon_connect(s, deps, "code", state, binder)
    assert view.provider == "mastodon" and view.account_handle == "@bob@m.example"
    assert seen.count("/api/v1/apps") == 1
    # Tenant B cannot see the registered app or its secret.
    async with world.sessions() as s, tenant_transaction(s, world.tenant_b, world.workspace_b):
        assert (await s.execute(text("SELECT count(*) FROM mastodon_apps"))).scalar_one() == 0


# ---------------------------------------------------------------- publications


@pytest.mark.asyncio
async def test_publish_flow_metrics_audit_and_cross_tenant_denial(world: World) -> None:
    bsky, content = Bsky(), FakeContent()
    deps = make_deps(world, bsky, content)
    channel = await connect(world, deps)
    asset = uuid4()
    pub_content = content.add(asset, "hello https://example.com", ["one", "two"])

    async with world.sessions() as s:
        with pytest.raises(AuthorizationDeniedError):
            await service.create_publication(
                s, deps, world.viewer_a, world.tenant_a, world.workspace_a,
                asset, channel.id, None, "v",
            )  # fmt: skip
        with pytest.raises(PublishingError) as info:
            await service.create_publication(
                s, deps, world.owner_a, world.tenant_a, world.workspace_a,
                uuid4(), channel.id, None, "unpublishable",
            )  # fmt: skip
        assert info.value.code == "content_not_publishable"
    view = await schedule(world, deps, channel.id, asset)
    again = await schedule(world, deps, channel.id, asset)  # unique (connection, version)
    assert again.id == view.id and view.status == "scheduled"
    assert asset in content.scheduled and deps.hints  # type: ignore[attr-defined]
    assert (await row(world, "SELECT count(*) AS n FROM jobs WHERE type = 'publish.execute'"))[
        0
    ].n >= 1

    await executor.execute_publication(deps, job_context(world, view.id))
    async with world.sessions() as s:
        listed = await service.list_publications(
            s,
            world.owner_a,
            world.tenant_a,
            world.workspace_a,
            from_=None,
            to=None,
            status="published",
        )
    assert [p.id for p in listed] == [view.id] and listed[0].external_url.startswith(
        "https://bsky.app/"
    )
    creates = [b for n, b in bsky.calls if n == "createRecord"]
    assert len(creates) == 2  # thread items (items override body)
    assert creates[1]["record"]["reply"]["root"] == creates[1]["record"]["reply"]["parent"]
    assert asset in content.published
    assert await row(
        world,
        "SELECT 1 FROM usage_events WHERE entitlement_key = 'publications.monthly' "
        "AND tenant_id = :t",
        t=world.tenant_a,
    )
    assert await row(
        world, "SELECT 1 FROM audit_events WHERE action = 'publication.attempt.published'"
    )

    # Re-delivery of the same job is a no-op (idempotent).
    await executor.execute_publication(deps, job_context(world, view.id))
    assert len([1 for n, _ in bsky.calls if n == "createRecord"]) == 2

    await executor.collect_metrics(deps, job_context(world, view.id, "publish.collect_metrics"))
    async with world.sessions() as s:
        listed = await service.list_publications(
            s, world.owner_a, world.tenant_a, world.workspace_a, from_=None, to=None, status=None
        )
    assert listed[0].metrics is not None and listed[0].metrics.likes == 4
    obs = await row(world, "SELECT provenance FROM metric_observations")
    assert obs and obs[0].provenance["collected_via"] == "official_api"

    # Cross-tenant denial: tenant B can neither list nor cancel tenant A's publication.
    async with world.sessions() as s:
        with pytest.raises(AuthorizationDeniedError):
            await service.list_publications(
                s,
                world.owner_b,
                world.tenant_a,
                world.workspace_a,
                from_=None,
                to=None,
                status=None,
            )
        with pytest.raises(AuthorizationDeniedError):
            await service.cancel_publication(
                s, world.owner_b, world.tenant_a, world.workspace_a, view.id, "c1"
            )
        with pytest.raises(PublishingError) as info:
            await service.cancel_publication(
                s, world.owner_b, world.tenant_b, world.workspace_b, view.id, "c2"
            )
        assert info.value.status == 404
        with pytest.raises(PublishingError) as info:  # published cannot be cancelled
            await service.cancel_publication(
                s, world.owner_a, world.tenant_a, world.workspace_a, view.id, "c3"
            )
        assert info.value.status == 409
        with pytest.raises(PublishingError):  # B's channel id space does not include A's
            await service.create_publication(
                s, deps, world.owner_b, world.tenant_b, world.workspace_b,
                asset, channel.id, None, "x-b",
            )  # fmt: skip
    assert pub_content.version_id


@pytest.mark.asyncio
async def test_policy_gate_stop_quota_content_and_reauth(world: World) -> None:
    bsky, content = Bsky(), FakeContent()
    deps = make_deps(world, bsky, content)
    channel = await connect(world, deps)

    # Emergency stop defers without calling the provider or consuming an attempt.
    a1 = uuid4()
    content.add(a1, "stopped")
    pub = await schedule(world, deps, channel.id, a1)
    async with world.admin.begin() as c:
        await c.execute(
            text(
                "INSERT INTO emergency_stops (id, tenant_id, capability, reason) "
                "VALUES (:id, :t, 'publishing', 'test')"
            ),
            {"id": uuid4(), "t": world.tenant_a},
        )
    await executor.execute_publication(deps, job_context(world, pub.id))
    assert not [1 for n, _ in bsky.calls if n == "createRecord"]
    state = (await row(world, "SELECT status, attempts FROM publications WHERE id = :i", i=pub.id))[
        0
    ]
    assert (state.status, state.attempts) == ("scheduled", 0)
    async with world.admin.begin() as c:
        await c.execute(
            text("UPDATE emergency_stops SET active = false WHERE tenant_id = :t"),
            {"t": world.tenant_a},
        )

    # Content that stops being publishable blocks (policy decision audited).
    del content.items[a1]
    await executor.execute_publication(deps, job_context(world, pub.id))
    assert (
        await row(world, "SELECT status, error_code FROM publications WHERE id = :i", i=pub.id)
    )[0].error_code == "content_not_publishable"
    assert await row(
        world,
        "SELECT 1 FROM audit_events WHERE action = 'publication.policy.content_not_publishable'",
    )

    # Quota (limit 2): two successes then the third is blocked.
    for _ in range(2):
        asset = uuid4()
        content.add(asset, "ok")
        p = await schedule(world, deps, channel.id, asset)
        await executor.execute_publication(deps, job_context(world, p.id))
    asset = uuid4()
    content.add(asset, "over quota")
    p3 = await schedule(world, deps, channel.id, asset)
    await executor.execute_publication(deps, job_context(world, p3.id))
    assert (await row(world, "SELECT error_code FROM publications WHERE id = :i", i=p3.id))[
        0
    ].error_code == "quota_exceeded"


@pytest.mark.asyncio
async def test_unauthorized_marks_connection_needs_reauth(world: World) -> None:
    bsky, content = Bsky(), FakeContent()
    deps = make_deps(world, bsky, content)
    channel = await connect(world, deps)
    bsky.status["createRecord"] = 401
    asset = uuid4()
    content.add(asset, "will 401")
    p4 = await schedule(world, deps, channel.id, asset)
    await executor.execute_publication(deps, job_context(world, p4.id))
    failed = (
        await row(world, "SELECT status, error_code FROM publications WHERE id = :i", i=p4.id)
    )[0]
    assert (failed.status, failed.error_code) == ("failed", "needs_reauth")
    assert (await row(world, "SELECT status FROM channel_connections WHERE id = :i", i=channel.id))[
        0
    ].status == "needs_reauth"
    # With the connection flagged, scheduling is refused and queued work is blocked.
    async with world.sessions() as s:
        with pytest.raises(PublishingError) as info:
            await service.create_publication(
                s, deps, world.owner_a, world.tenant_a, world.workspace_a,
                asset, channel.id, None, "after-reauth",
            )  # fmt: skip
        assert info.value.code == "channel_not_active"


@pytest.mark.asyncio
async def test_transient_errors_retry_and_rate_limit_defers(world: World) -> None:
    bsky, content = Bsky(), FakeContent()
    deps = make_deps(world, bsky, content, publishing_rate_per_connection_per_hour=1)
    channel = await connect(world, deps)
    asset = uuid4()
    content.add(asset, "flaky")
    pub = await schedule(world, deps, channel.id, asset)
    bsky.status["createRecord"] = 503
    with pytest.raises(JobRetryableError):
        await executor.execute_publication(deps, job_context(world, pub.id))
    state = (await row(world, "SELECT status, attempts FROM publications WHERE id = :i", i=pub.id))[
        0
    ]
    assert (state.status, state.attempts) == ("publishing", 1)
    del bsky.status["createRecord"]
    # The per-connection limit (1/hour) already consumed: the retry defers without an attempt.
    await executor.execute_publication(deps, job_context(world, pub.id))
    state = (await row(world, "SELECT status, attempts FROM publications WHERE id = :i", i=pub.id))[
        0
    ]
    assert (state.status, state.attempts) == ("scheduled", 1)


@pytest.mark.asyncio
async def test_future_publication_defers_and_cancel_is_idempotent(world: World) -> None:
    bsky, content = Bsky(), FakeContent()
    deps = make_deps(world, bsky, content)
    channel = await connect(world, deps)
    asset = uuid4()
    content.add(asset, "later")
    when = datetime.now(UTC) + timedelta(hours=2)
    pub = await schedule(world, deps, channel.id, asset, when)
    due = await row(
        world, "SELECT next_run_at FROM jobs WHERE payload->>'publication_id' = :p", p=str(pub.id)
    )
    assert due[0].next_run_at > datetime.now(UTC) + timedelta(hours=1)
    await executor.execute_publication(deps, job_context(world, pub.id))
    assert not bsky.calls[-1][0] == "createRecord"
    async with world.sessions() as s:
        cancelled = await service.cancel_publication(
            s, world.owner_a, world.tenant_a, world.workspace_a, pub.id, "cancel-1"
        )
        replay = await service.cancel_publication(
            s, world.owner_a, world.tenant_a, world.workspace_a, pub.id, "cancel-1"
        )
    assert cancelled.status == replay.status == "cancelled"
    await executor.execute_publication(deps, job_context(world, pub.id))  # cancelled: no-op
    assert not [1 for n, _ in bsky.calls if n == "createRecord"]


# ---------------------------------------------------------------- RLS on every table


@pytest.mark.asyncio
@pytest.mark.parametrize("table", RLS_TABLES)
async def test_rls_denies_cross_tenant_reads_and_writes(world: World, table: str) -> None:
    bsky, content = Bsky(), FakeContent()
    deps = make_deps(world, bsky, content)
    channel = await connect(world, deps)
    asset = uuid4()
    content.add(asset, "rls")
    pub = await schedule(world, deps, channel.id, asset)
    await executor.execute_publication(deps, job_context(world, pub.id))
    await executor.collect_metrics(deps, job_context(world, pub.id, "publish.collect_metrics"))
    # mastodon_apps needs a row for this tenant too (written as the runtime role).
    async with world.sessions() as s, tenant_transaction(s, world.tenant_a, world.workspace_a):
        secret = await deps.store.put_secret(s, world.tenant_a, world.workspace_a, "x", "y")
        await s.execute(
            text(
                "INSERT INTO mastodon_apps (id, tenant_id, workspace_id, instance_host, "
                "redirect_uri, client_id, secret_id, scopes) VALUES (:id, :t, :w, 'm.example', "
                "'https://x/cb', 'cid', :s, 'read')"
            ),
            {"id": uuid4(), "t": world.tenant_a, "w": world.workspace_a, "s": secret},
        )
    owned = await row(world, f"SELECT count(*) AS n FROM {table}")  # noqa: S608
    assert owned[0].n >= 1

    async with world.sessions() as s, tenant_transaction(s, world.tenant_b, world.workspace_b):
        assert (await s.execute(text(f"SELECT count(*) FROM {table}"))).scalar_one() == 0  # noqa: S608
        if table != "metric_observations":  # append-only for the runtime role (no UPDATE grant)
            updated = await s.execute(text(f"UPDATE {table} SET tenant_id = tenant_id"))  # noqa: S608
            assert updated.rowcount == 0

    # Structural guarantee: forced RLS plus a policy with a WITH CHECK on the tenant column.
    async with world.sessions() as s, tenant_transaction(s, world.tenant_a, world.workspace_a):
        flags = (
            await s.execute(
                text("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = :t"),
                {"t": table},
            )
        ).one()
        assert tuple(flags) == (True, True)
        policies = (
            await s.execute(
                text(
                    "SELECT with_check FROM pg_policies WHERE tablename = :t "
                    "AND 'aura_runtime' = ANY(roles)"
                ),
                {"t": table},
            )
        ).all()
        assert policies and all("aura.tenant_id" in p.with_check for p in policies)

    # Writing a row that belongs to another tenant is rejected by RLS.
    async with world.sessions() as s:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(s, world.tenant_b, world.workspace_b):
                await s.execute(
                    text(
                        "INSERT INTO encrypted_secrets (id, tenant_id, workspace_id, purpose, "
                        "key_id, nonce, ciphertext, wrapped_dek) VALUES (:id, :t, :w, 'x', 'k', "
                        "'\\x00', '\\x00', '\\x00')"
                    ),
                    {"id": uuid4(), "t": world.tenant_a, "w": world.workspace_a},
                )


@pytest.mark.asyncio
async def test_metrics_sweeper_returns_identifiers_for_published_only(world: World) -> None:
    bsky, content = Bsky(), FakeContent()
    deps = make_deps(world, bsky, content)
    channel = await connect(world, deps)
    asset = uuid4()
    content.add(asset, "sweep")
    pub = await schedule(world, deps, channel.id, asset)
    # The sweeper is global and the database is shared with other tests, so assert on our own
    # publication's jobs rather than on the swept total.
    sql = "SELECT payload FROM jobs WHERE type = 'publish.collect_metrics'"

    async def mine() -> int:
        return sum(1 for j in await row(world, sql) if j.payload["publication_id"] == str(pub.id))

    await service.sweep_metric_collections(world.sessions, deps)
    assert await mine() == 0  # not yet published
    await executor.execute_publication(deps, job_context(world, pub.id))
    count = await service.sweep_metric_collections(world.sessions, deps)
    assert count >= 1
    assert await mine() >= 1
    await executor.collect_metrics(deps, job_context(world, pub.id, "publish.collect_metrics"))
    before = await mine()
    await service.sweep_metric_collections(world.sessions, deps)
    assert await mine() == before  # collected recently: no new job
