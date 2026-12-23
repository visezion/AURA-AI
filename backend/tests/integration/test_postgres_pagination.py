"""Live-PostgreSQL tests for keyset pagination of the console list endpoints.

Every paginated list is walked page by page and must (a) return each row exactly once in a stable
order and (b) never cross the tenant/workspace boundary, even when a cursor minted in one tenant
is replayed in another (a cursor confers no access). Skipped unless the PostgreSQL URLs are set.
"""

from datetime import UTC, datetime
from uuid import uuid4

import pytest
from test_postgres_campaigns import (  # noqa: F401, F811
    ADMIN_DATABASE_URL,
    APP_DATABASE_URL,
    World,
    body,
    create,
    world,
)

from app.analytics import service as analytics
from app.campaigns import service
from app.core.pagination import InvalidCursorError, encode_cursor
from app.email import campaigns as email_campaigns
from app.email import leads as email_leads
from app.knowledge import service as knowledge
from app.publishing import service as publishing
from app.research import service as research

pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.skipif(
        not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
        reason="AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are required",
    ),
]
# The imported `world` fixture is intentionally shadowed by the test parameter (pytest idiom).
# ruff: noqa: F811

BASE = "https://aura.example.test"


async def _walk(fetch, size: int) -> tuple[list[dict], int]:
    """Follow next_cursor until exhausted; returns (items, pages)."""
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
        assert pages < 50, "cursor did not terminate"


async def test_campaigns_paginate_stably_and_never_cross_tenants(world: World) -> None:
    mine = [(await create(world, name=f"A{i}"))["id"] for i in range(5)]
    async with world.sessions() as s:
        theirs = [
            (
                await service.create_campaign(
                    s,
                    world.owner_b,
                    world.tb,
                    world.wb,
                    body(world, product_id=world.product_b, name=f"B{i}"),
                    str(uuid4()),
                )
            )["id"]
            for i in range(3)
        ]

    async def fetch_a(cursor, size):
        async with world.sessions() as s:
            return await service.list_campaigns(
                s, world.owner_a, world.ta, world.wa, status=None, limit=size, cursor=cursor
            )

    items, pages = await _walk(fetch_a, 2)
    ids = [row["id"] for row in items]
    assert pages == 3 and len(ids) == 5 and set(ids) == set(mine)
    assert not set(ids) & set(theirs)
    # Newest first, no duplicates, identical order on a second walk.
    assert [row["created_at"] for row in items] == sorted(
        (row["created_at"] for row in items), reverse=True
    )
    again, _ = await _walk(fetch_a, 3)
    assert [row["id"] for row in again] == ids

    # A cursor minted in tenant A, replayed in tenant B's own scope, yields only B rows.
    async with world.sessions() as s:
        first = await service.list_campaigns(
            s, world.owner_a, world.ta, world.wa, status=None, limit=1
        )
        replayed = await service.list_campaigns(
            s, world.owner_b, world.tb, world.wb, status=None, limit=50, cursor=first.next_cursor
        )
    assert {row["id"] for row in replayed} <= set(theirs)

    async with world.sessions() as s:
        with pytest.raises(InvalidCursorError):
            await service.list_campaigns(
                s, world.owner_a, world.ta, world.wa, status=None, limit=2, cursor="not-a-cursor"
            )
        with pytest.raises(InvalidCursorError):  # wrong arity for this endpoint
            await service.list_campaigns(
                s, world.owner_a, world.ta, world.wa, status=None, limit=2,
                cursor=encode_cursor("only-one"),
            )  # fmt: skip


async def test_analytics_sites_and_links_paginate_within_the_workspace(world: World) -> None:
    async with world.sessions() as s:
        for i in range(3):
            await analytics.create_site(
                s, world.owner_a, world.ta, world.wa, name=f"Site {i}", product_id=None,
                domains=[f"a{i}.example.test"], props_allowlist=[], retention_days=30,
                idempotency_key=str(uuid4()), base_url=BASE,
            )  # fmt: skip
        await analytics.create_site(
            s, world.owner_b, world.tb, world.wb, name="Other", product_id=None,
            domains=["b.example.test"], props_allowlist=[], retention_days=30,
            idempotency_key=str(uuid4()), base_url=BASE,
        )  # fmt: skip
        for i in range(3):
            await analytics.create_link(
                s, world.owner_a, world.ta, world.wa,
                fields={"destination_url": f"https://example.test/{i}", "label": f"L{i}"},
                idempotency_key=str(uuid4()), base_url=BASE,
            )  # fmt: skip
        await analytics.create_link(
            s, world.owner_b, world.tb, world.wb,
            fields={"destination_url": "https://example.test/other", "label": "other"},
            idempotency_key=str(uuid4()), base_url=BASE,
        )  # fmt: skip

    async def sites(cursor, size):
        async with world.sessions() as s:
            return await analytics.list_sites(
                s, world.owner_a, world.ta, world.wa, base_url=BASE, limit=size, cursor=cursor
            )

    async def links(cursor, size):
        async with world.sessions() as s:
            return await analytics.list_links(
                s, world.owner_a, world.ta, world.wa, base_url=BASE, status=None,
                product_id=None, limit=size, cursor=cursor,
            )  # fmt: skip

    site_items, site_pages = await _walk(sites, 2)
    link_items, link_pages = await _walk(links, 2)
    assert site_pages == 2 and len(site_items) == 3
    assert link_pages == 2 and len(link_items) == 3
    assert all(row["name"].startswith("Site") for row in site_items)
    assert all(row["label"].startswith("L") for row in link_items)


async def test_remaining_paginated_queries_execute_and_stay_scoped(world: World) -> None:
    """Exercise the cursor branch of every other paginated query against the real schema."""
    stamp = encode_cursor(datetime.now(UTC), uuid4())
    slot = encode_cursor(datetime.now(UTC), "mastodon", uuid4())
    lead = encode_cursor(10, datetime.now(UTC), uuid4())
    async with world.sessions() as s:
        assert (
            await publishing.list_publications(
                s,
                world.owner_a,
                world.ta,
                world.wa,
                from_=None,
                to=None,
                status=None,
                limit=5,
                cursor=stamp,
            )  # fmt: skip
            == []
        )
        assert (
            await knowledge.list_sources(
                s, world.owner_a, world.ta, world.wa, world.product_a, limit=5, cursor=stamp
            )
            == []
        )
        assert (
            await research.list_runs(
                s, world.owner_a, world.ta, world.wa, world.product_a, limit=5, cursor=stamp
            )
            == []
        )
        created = await create(world)
        plan = await service.list_plan(
            s, world.owner_a, world.ta, world.wa, created["id"], None, None, limit=5, cursor=slot
        )
        assert plan == [] and plan.next_cursor is None
        mail = await email_campaigns.list_campaigns(
            s, world.owner_a, world.ta, world.wa, None, 5, 0, stamp
        )
        assert mail["items"] == [] and mail["next_cursor"] is None
        leads = await email_leads.list_leads(
            s, world.owner_a, world.ta, world.wa, stage=None, product_id=None, limit=5,
            offset=0, cursor=lead,
        )  # fmt: skip
        assert leads["items"] == [] and leads["next_cursor"] is None
