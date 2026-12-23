"""Zero-click bundled local brain against live PostgreSQL and a fake Ollama (ADR-052)."""

from collections.abc import AsyncIterator
from uuid import uuid4

import pytest
import pytest_asyncio
from ai_pipeline_support import (
    ADMIN_DATABASE_URL,
    APP_DATABASE_URL,
    Endpoint,
    World,
    build_world,
    install_runtime,
    make_settings,
    rows,
    step_content,
    step_knowledge,
)
from ollama_fake_server import FakeOllama
from sqlalchemy import text

from app.core.config import DeploymentModel, Settings
from app.core.tenancy import tenant_transaction
from app.gateway.bundled import (
    BUNDLED_AUDIT_ACTION,
    BUNDLED_PROVIDER_NAME,
    provision_awaiting,
    provision_organization,
    provision_tenant,
)
from app.gateway.executor import GatewayRuntime

pytestmark = pytest.mark.skipif(
    not (ADMIN_DATABASE_URL and APP_DATABASE_URL), reason="live PostgreSQL URLs not configured"
)


@pytest_asyncio.fixture
async def fake() -> AsyncIterator[FakeOllama]:
    server = FakeOllama(context_lengths={"llama3.2:3b": 131072})
    await server.start()
    yield server
    await server.stop()


def _settings(fake: FakeOllama, **overrides: object) -> Settings:
    base: dict[str, object] = {
        "environment": "development",
        "deployment_model": DeploymentModel.SELF_HOSTED,
        "ai_allow_private_provider_hosts": True,
        "ai_bundled_local_brain_url": fake.base_url,
    }
    return Settings(_env_file=None, **{**base, **overrides})  # type: ignore[arg-type]


async def _providers(world: World, tenant, workspace) -> list:
    return await rows(
        world, tenant, workspace,
        "SELECT id, display_name, preset_key, billing_mode, locality, enabled, base_url, models, "
        "idempotency_key FROM ai_provider_configs",
    )  # fmt: skip


async def _marker(world: World, tenant) -> object:
    async with world.admin.begin() as c:
        return (
            await c.execute(
                text("SELECT ai_bundled_brain_provisioned_at FROM organizations WHERE id = :t"),
                {"t": tenant},
            )
        ).scalar_one()


@pytest.mark.asyncio
async def test_provisions_org_with_discovered_models_and_audit(
    fake: FakeOllama, monkeypatch: pytest.MonkeyPatch
) -> None:
    runtime = install_runtime(monkeypatch)
    settings = _settings(fake)
    async with build_world() as world:
        assert await provision_tenant(world.sessions, settings, runtime, world.ta) == "provisioned"
        providers = await _providers(world, world.ta, world.wa)
        assert len(providers) == 1
        row = providers[0]
        assert row.display_name == BUNDLED_PROVIDER_NAME and row.preset_key == "ollama"
        assert row.billing_mode == "local_no_incremental_cost" and row.locality == "local"
        assert row.enabled and row.base_url == fake.base_url
        assert row.idempotency_key == "bundled-local-brain"
        models = {m["id"]: m for m in row.models}
        assert set(models) == {fake.chat_model, fake.embed_model}
        assert models[fake.chat_model]["context_tokens"] == 16_384  # 131072 advertised, capped
        assert "embeddings" in models[fake.embed_model]["capabilities"]
        audits = await rows(
            world, world.ta, world.wa,
            "SELECT action, resource_id FROM audit_events WHERE action = :a",
            a=BUNDLED_AUDIT_ACTION,
        )  # fmt: skip
        assert len(audits) == 1 and audits[0].resource_id == row.id
        assert await _marker(world, world.ta) is not None
        # A second run neither duplicates nor audits again.
        assert (
            await provision_organization(world.sessions, settings, world.ta, fake.base_url, tuple())
            == "skipped_already_provisioned"
        )
        assert len(await _providers(world, world.ta, world.wa)) == 1


@pytest.mark.asyncio
async def test_skips_org_that_already_has_a_provider(
    fake: FakeOllama, monkeypatch: pytest.MonkeyPatch
) -> None:
    runtime = install_runtime(monkeypatch)
    async with build_world() as world:
        async with world.admin.begin() as c:
            await c.execute(
                text(
                    "INSERT INTO ai_provider_configs (id, tenant_id, connector_type, "
                    "display_name, base_url, billing_mode, locality, allowed_classifications, "
                    "models, enabled, version, idempotency_key, settings) VALUES (:id, :t, "
                    "'ollama', 'My own brain', 'http://elsewhere:11434', "
                    "'local_no_incremental_cost', 'local', '[]'::jsonb, '[]'::jsonb, true, 1, "
                    "'mine', '{}'::jsonb)"
                ),
                {"id": uuid4(), "t": world.ta},
            )
        counts = await provision_awaiting(world.sessions, _settings(fake), runtime)
        assert counts["provisioned"] >= 1  # org B (and any other empty org in this database)
        providers = await _providers(world, world.ta, world.wa)
        assert [p.display_name for p in providers] == ["My own brain"]
        # Even asked directly, the explicit choice is respected and the org is marked done.
        out = await provision_tenant(world.sessions, _settings(fake), runtime, world.ta)
        assert out in {"skipped_has_provider", "skipped_already_provisioned"}
        assert [p.display_name for p in await _providers(world, world.ta, world.wa)] == [
            "My own brain"
        ]


@pytest.mark.asyncio
async def test_deleted_provider_is_not_readded(
    fake: FakeOllama, monkeypatch: pytest.MonkeyPatch
) -> None:
    runtime = install_runtime(monkeypatch)
    settings = _settings(fake)
    async with build_world() as world:
        assert await provision_tenant(world.sessions, settings, runtime, world.ta) == "provisioned"
        async with world.sessions() as session:
            async with tenant_transaction(session, world.ta):
                await session.execute(
                    text("DELETE FROM ai_provider_configs WHERE tenant_id = :t"), {"t": world.ta}
                )
        assert await _providers(world, world.ta, world.wa) == []
        counts = await provision_awaiting(world.sessions, settings, runtime)
        assert await _providers(world, world.ta, world.wa) == []  # the admin's deletion stands
        assert counts["provisioned"] >= 1  # org B still got its brain from the same sweep
        assert len(await _providers(world, world.tb, world.wb)) == 1


@pytest.mark.asyncio
async def test_ollama_down_creates_nothing_and_never_raises(
    fake: FakeOllama, monkeypatch: pytest.MonkeyPatch
) -> None:
    runtime = install_runtime(monkeypatch)
    settings = _settings(fake)
    await fake.stop()
    async with build_world() as world:
        assert await provision_tenant(world.sessions, settings, runtime, world.ta) == "unavailable"
        counts = await provision_awaiting(world.sessions, settings, runtime)
        assert dict(counts) == {"unavailable": 1}
        assert await _providers(world, world.ta, world.wa) == []
        assert await _marker(world, world.ta) is None  # still eligible for the next attempt


@pytest.mark.asyncio
async def test_unset_or_cloud_saas_does_nothing(
    fake: FakeOllama, monkeypatch: pytest.MonkeyPatch
) -> None:
    runtime = install_runtime(monkeypatch)
    async with build_world() as world:
        for settings in (
            _settings(fake, ai_bundled_local_brain_url=None),
            _settings(fake, deployment_model=DeploymentModel.CLOUD_SAAS),
        ):
            assert await provision_tenant(world.sessions, settings, runtime, world.ta) == (
                "unavailable"
            )
            assert dict(await provision_awaiting(world.sessions, settings, runtime)) == {
                "disabled": 1
            }
        assert await _providers(world, world.ta, world.wa) == []
        assert await _marker(world, world.ta) is None
        assert not [r for r in fake.requests if r.path != "/api/tags"]


@pytest.mark.asyncio
async def test_provisioning_org_a_never_touches_org_b(
    fake: FakeOllama, monkeypatch: pytest.MonkeyPatch
) -> None:
    runtime = install_runtime(monkeypatch)
    settings = _settings(fake)
    async with build_world() as world:
        assert await provision_tenant(world.sessions, settings, runtime, world.ta) == "provisioned"
        assert len(await _providers(world, world.ta, world.wa)) == 1
        assert await _providers(world, world.tb, world.wb) == []
        assert await _marker(world, world.tb) is None
        audits_b = await rows(
            world, world.tb, world.wb,
            "SELECT 1 FROM audit_events WHERE action = :a", a=BUNDLED_AUDIT_ACTION,
        )  # fmt: skip
        assert audits_b == []
        # Runtime role under tenant B's context cannot see A's provider, nor claim A's marker.
        async with world.sessions() as session:
            async with tenant_transaction(session, world.tb):
                seen = (
                    await session.execute(
                        text("SELECT count(*) FROM ai_provider_configs WHERE tenant_id = :a"),
                        {"a": world.ta},
                    )
                ).scalar_one()
                touched = (
                    await session.execute(
                        text(
                            "UPDATE organizations SET ai_bundled_brain_provisioned_at = NULL "
                            "WHERE id = :a"
                        ),
                        {"a": world.ta},
                    )
                ).rowcount
        assert seen == 0 and touched == 0
        assert await _marker(world, world.ta) is not None


@pytest.mark.asyncio
async def test_agent_runs_in_a_provisioned_org_route_to_the_bundled_provider(
    fake: FakeOllama, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No pinned routes: embeddings and the content agent run on the bundled provider."""
    runtime: GatewayRuntime = install_runtime(monkeypatch)
    settings = _settings(fake)
    async with build_world() as world:
        assert await provision_tenant(world.sessions, settings, runtime, world.ta) == "provisioned"
        provider = (await _providers(world, world.ta, world.wa))[0]
        assert await rows(
            world, world.ta, world.wa, "SELECT 1 FROM ai_agent_routes"
        ) == []  # nothing pinned  # fmt: skip
        endpoint = Endpoint(
            url=fake.base_url, chat_model=fake.chat_model, embed_model=fake.embed_model, fake=fake
        )
        source_id = await step_knowledge(world, endpoint, runtime)
        await step_content(world, endpoint, source_id, provider.id)
        blocked = await rows(
            world, world.ta, world.wa,
            "SELECT count(*) AS n FROM ai_requests WHERE outcome <> 'succeeded'",
        )  # fmt: skip
        assert blocked[0].n == 0
    assert make_settings() is not None
