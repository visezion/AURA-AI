"""Live-PostgreSQL tests for the autopilot run-log read.

The service is checked for: tenant/workspace scoping (rows of the other tenant never
appear, a cursor replayed in another tenant confers nothing), cross-tenant denial, viewer read
access, filter validation and stable keyset pagination. Skipped unless the PostgreSQL URLs are set.
"""

from uuid import UUID, uuid4

import pytest
from sqlalchemy import text
from test_postgres_campaigns import (  # noqa: F401, F811
    ADMIN_DATABASE_URL,
    APP_DATABASE_URL,
    World,
    body,
    create,
    world,
)

from app.campaigns import automation, service
from app.core.authorization import AuthorizationDeniedError
from app.core.tenancy import tenant_transaction

pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.skipif(
        not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
        reason="AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are required",
    ),
]
# The imported `world` fixture is intentionally shadowed by the test parameter (pytest idiom).
# ruff: noqa: F811


async def _insert_cycle(
    world: World, tenant: UUID, workspace: UUID, campaign_id: UUID, outcome: str, key: str
) -> None:
    async with world.sessions() as s:
        async with tenant_transaction(s, tenant, workspace):
            await s.execute(
                text(
                    "INSERT INTO campaign_cycles (id, tenant_id, workspace_id, campaign_id, "
                    "cycle_key, outcome, summary, reasoning) VALUES (gen_random_uuid(), :t, :w, "
                    ":c, :k, :o, CAST(:s AS jsonb), CAST(:r AS jsonb))"
                ),
                {
                    "t": tenant, "w": workspace, "c": campaign_id, "k": key, "o": outcome,
                    "s": '{"drafted": 2, "failures": 0}', "r": '["evidence"]',
                },
            )  # fmt: skip


async def _walk(fetch, size: int) -> tuple[list[dict], int]:
    items: list[dict] = []
    cursor = None
    pages = 0
    while True:
        page = await fetch(cursor, size)
        pages += 1
        items.extend(page)
        cursor = page.next_cursor
        if cursor is None:
            return items, pages
        assert pages < 50


# --------------------------------------------------------------------------------- cycles
async def test_cycles_are_scoped_paginated_filterable_and_denied_cross_tenant(
    world: World,
) -> None:
    cid = (await create(world))["id"]
    other = (await create(world, name="Other"))["id"]
    async with world.sessions() as s:
        theirs = (
            await service.create_campaign(
                s, world.owner_b, world.tb, world.wb,
                body(world, product_id=world.product_b, name="Theirs"), str(uuid4()),
            )
        )["id"]  # fmt: skip
    for n, outcome in enumerate(("completed", "failed", "completed", "paused", "skipped")):
        await _insert_cycle(world, world.ta, world.wa, cid, outcome, f"c-{n}")
    await _insert_cycle(world, world.ta, world.wa, other, "completed", "o-1")
    await _insert_cycle(world, world.tb, world.wb, theirs, "failed", "b-1")

    async def fetch(cursor, size):
        async with world.sessions() as s:
            return await automation.list_cycles(
                s, world.owner_a, world.ta, world.wa, campaign_id=None, outcome=None,
                limit=size, cursor=cursor,
            )  # fmt: skip

    items, pages = await _walk(fetch, 4)
    assert len(items) == 6 and pages == 2
    assert len({i["id"] for i in items}) == 6  # each row exactly once
    assert theirs not in {i["campaign_id"] for i in items}
    stamps = [i["created_at"] for i in items]
    assert stamps == sorted(stamps, reverse=True)
    sample = items[0]
    assert sample["campaign_name"] in {"Launch", "Other"}
    assert isinstance(sample["summary"], dict) and sample["summary"]["drafted"] == 2
    assert sample["reasoning"] == ["evidence"]

    async with world.sessions() as s:
        failed = await automation.list_cycles(
            s, world.owner_a, world.ta, world.wa, campaign_id=None, outcome="failed", limit=10
        )
        only_other = await automation.list_cycles(
            s, world.owner_a, world.ta, world.wa, campaign_id=other, outcome=None, limit=10
        )
        assert [i["outcome"] for i in failed] == ["failed"]
        assert [i["campaign_id"] for i in only_other] == [other]
        # filtering by another tenant's campaign id yields nothing, never their rows
        foreign = await automation.list_cycles(
            s, world.owner_a, world.ta, world.wa, campaign_id=theirs, outcome=None, limit=10
        )
        assert list(foreign) == []
        with pytest.raises(service.CampaignError) as bad:
            await automation.list_cycles(
                s, world.owner_a, world.ta, world.wa, campaign_id=None, outcome="bogus", limit=10
            )
        assert bad.value.status == 422

    async with world.sessions() as s:
        assert len(
            await automation.list_cycles(
                s, world.viewer_a, world.ta, world.wa, campaign_id=None, outcome=None, limit=50
            )
        ) == 6  # fmt: skip
        with pytest.raises(AuthorizationDeniedError):
            await automation.list_cycles(
                s, world.owner_b, world.ta, world.wa, campaign_id=None, outcome=None, limit=5
            )
        page = await automation.list_cycles(
            s, world.owner_a, world.ta, world.wa, campaign_id=None, outcome=None, limit=2
        )
        replay = await automation.list_cycles(
            s, world.owner_b, world.tb, world.wb, campaign_id=None, outcome=None, limit=10,
            cursor=page.next_cursor,
        )  # fmt: skip
        assert {i["campaign_id"] for i in replay} <= {theirs}
