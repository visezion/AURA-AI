# ruff: noqa: E501, S105, S106, S608
"""Live-PostgreSQL tests for the growth summary: aggregation, filters, honesty, tenant denial.

Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set (CI sets them).
"""

import asyncio
import json
import os
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.admin import service as admin_service
from app.analytics import growth
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError

ADMIN_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")
pytestmark = pytest.mark.skipif(
    not ADMIN_URL or not APP_URL, reason="PostgreSQL growth test URLs are not configured"
)
TODAY = datetime.now(UTC).date()


@dataclass
class Env:
    engine: object
    admin: object
    ta: UUID
    tb: UUID
    wa: UUID
    wa2: UUID
    wb: UUID
    p1: UUID
    p2: UUID
    owner: IdentityPrincipal
    viewer: IdentityPrincipal
    outsider: IdentityPrincipal
    owner_id: UUID


async def ins(c, table: str, **cols) -> None:
    names = ", ".join(cols)
    values = ", ".join(
        f"CAST(:{k} AS jsonb)" if isinstance(v, dict | list) else f":{k}" for k, v in cols.items()
    )
    params = {k: json.dumps(v) if isinstance(v, dict | list) else v for k, v in cols.items()}
    await c.execute(text(f"INSERT INTO {table} ({names}) VALUES ({values})"), params)


async def seed_workspace_data(
    c, *, t: UUID, w: UUID, p1: UUID, p2: UUID, owner_id: UUID, scale: int, tag: str
) -> None:
    """Deterministic data; ``scale`` multiplies counts so another tenant's numbers differ."""
    common = {"tenant_id": t, "workspace_id": w}
    now = datetime.now(UTC)
    old = now - timedelta(days=60)
    # --- sites + traffic
    sites = {}
    for product, key in ((p1, "s1"), (p2, "s2")):
        sites[key] = uuid4()
        await ins(
            c, "analytics_sites", id=sites[key], **common, product_id=product, name=key,
            site_key=f"ak_{uuid4().hex[:24]}", domains=["example.com"], idempotency_key=f"{tag}{key}",
            created_by=owner_id, rolled_up_through=now,
        )  # fmt: skip
    for site, day, pv, vi in (
        ("s1", TODAY - timedelta(days=3), 10 * scale, 4 * scale),
        ("s1", TODAY - timedelta(days=2), 5 * scale, 2 * scale),
        ("s1", TODAY - timedelta(days=60), 7 * scale, 50 * scale),  # outside a 30-day period
        ("s2", TODAY - timedelta(days=2), 20 * scale, 100 * scale),
    ):
        await ins(
            c, "analytics_daily", **common, site_id=sites[site], day=day, pageviews=pv, visitors=vi
        )
    for visitor in ("v1", "v2", "v2"):  # live today: 3 pageviews, 2 distinct visitors
        await ins(
            c, "analytics_events", **common, site_id=sites["s1"], event_type="pageview",
            path="/", visitor_hash=visitor + tag,
        )  # fmt: skip
    # --- tracked links
    for product, clicks in ((p1, 7 * scale), (p2, 9 * scale)):
        link = uuid4()
        await ins(
            c, "tracked_links", id=link, **common, product_id=product, slug=uuid4().hex[:14],
            destination_url="https://example.com", idempotency_key=f"{tag}{link}", created_by=owner_id,
        )  # fmt: skip
        await ins(
            c, "analytics_attribution_daily", **common, day=TODAY - timedelta(days=1), kind="link",
            key=str(link), link_id=link, product_id=product, clicks=clicks, visits=0,
        )  # fmt: skip
    # --- contacts, consents, forms, leads
    lst = uuid4()
    await ins(c, "email_lists", id=lst, **common, name="L", idempotency_key=f"{tag}l")
    forms = {}
    for product, key in ((p1, "f1"), (p2, "f2")):
        forms[key] = uuid4()
        await ins(
            c, "signup_forms", id=forms[key], **common, name=key, token_hash=uuid4().hex + uuid4().hex,
            token_prefix="x", list_id=lst, consent_texts={}, current_consent_version="v1",
            idempotency_key=f"{tag}{key}", product_id=product,
        )  # fmt: skip
    contacts = {}
    for key, source in (
        ("c1", "signup_form"),
        ("c2", "signup_form"),
        ("c3", "import_with_consent"),
    ):
        contacts[key] = uuid4()
        await ins(
            c, "contacts", id=contacts[key], **common, email=f"{key}-{tag}@x.test",
            email_hash=uuid4().hex + uuid4().hex, source=source,
        )  # fmt: skip
        await ins(
            c, "consents", id=uuid4(), **common, contact_id=contacts[key], purpose="newsletter",
            method="imported_attested" if key == "c3" else "double_opt_in", status="granted",
        )  # fmt: skip
    for contact, form in (("c1", "f1"), ("c2", "f2")):
        await ins(
            c, "email_tokens", id=uuid4(), **common, token_hash=uuid4().hex + uuid4().hex,
            purpose="confirm", contact_id=contacts[contact], form_id=forms[form],
            expires_at=now + timedelta(days=1),
        )  # fmt: skip
    for contact, product, stage, created in (
        ("c1", p1, "won", now), ("c3", p1, "new", now), ("c2", p2, "qualified", now), ("c1", p2, "lost", old),
    ):  # fmt: skip
        await ins(
            c, "leads", id=uuid4(), **common, contact_id=contacts[contact], product_id=product,
            stage=stage, idempotency_key=f"{tag}{uuid4()}", created_at=created,
        )  # fmt: skip
    # --- campaigns, agent runs
    for product, status in ((p1, "active"), (p2, "draft")):
        await ins(
            c, "campaigns", id=uuid4(), **common, product_id=product, name="C", objective="awareness",
            start_date=TODAY, owner_user_id=owner_id, owner_issuer="i", owner_subject="s",
            idempotency_key=f"{tag}{uuid4()}", status=status,
        )  # fmt: skip
    for product, status in ((p1, "succeeded"), (p1, "succeeded"), (p1, "failed"), (p2, "blocked")):
        await ins(
            c, "agent_runs", id=uuid4(), **common, agent_key="a", profile_version=1, product_id=product,
            input={}, requested_by_user_id=owner_id, requester_issuer="i", requester_subject="s",
            idempotency_key=f"{tag}{uuid4()}", status=status,
        )  # fmt: skip
    # --- AI requests: two priced (one uncertain), one unpriced, one old
    for outcome, tin, tout, cost, certain, created in (
        ("succeeded", 100, 50, "0.01", True, now), ("failed", 10, 0, "0.002", False, now),
        ("blocked", 0, 0, None, False, now), ("succeeded", 999, 999, "5", True, old),
    ):  # fmt: skip
        await ins(
            c, "ai_requests", id=uuid4(), **common, actor_user_id=owner_id,
            idempotency_key=f"{tag}{uuid4()}", request_hash="h", prompt_hash="h", agent_key="a",
            task_class="t", data_classification="internal", outcome=outcome, input_tokens=tin,
            output_tokens=tout, cost_estimate_usd=cost, cost_certain=certain, created_at=created,
        )  # fmt: skip
    # --- publications and one metric observation
    connection = uuid4()
    await ins(
        c, "channel_connections", id=connection, **common, provider="mastodon", display_name="M",
        account_handle="@m", account_id="1", instance_url="https://m.test", created_by=owner_id,
    )  # fmt: skip
    for index in range(2):
        publication = uuid4()
        await ins(
            c, "publications", id=publication, **common, content_asset_id=uuid4(),
            content_version_id=uuid4(), channel_connection_id=connection, status="published",
            published_at=now, created_by=owner_id, idempotency_key=f"{tag}{publication}",
        )  # fmt: skip
        if index == 0:
            await ins(
                c, "metric_observations", id=uuid4(), **common, publication_id=publication,
                source="provider_api", metrics={"likes": 3, "reposts": 1}, provenance={},
            )  # fmt: skip


@pytest_asyncio.fixture
async def env() -> AsyncIterator[Env]:
    assert ADMIN_URL and APP_URL
    process = await asyncio.create_subprocess_exec(  # noqa: S603
        sys.executable, "-m", "alembic", "-c", "alembic.ini", "upgrade", "head",
        cwd=Path(__file__).parents[2], env={**os.environ, "AURA_MIGRATION_DATABASE_URL": ADMIN_URL},
    )  # fmt: skip
    assert await process.wait() == 0
    admin = create_async_engine(ADMIN_URL)
    ta, tb, wa, wa2, wb, owner_id, viewer_id, outsider_id, p1, p2, pb1, pb2 = (
        uuid4() for _ in range(12)
    )
    suffix = uuid4().hex[:8]
    users = {owner_id: "gr-owner", viewer_id: "gr-viewer", outsider_id: "gr-outsider"}
    identities = {
        user: IdentityPrincipal(
            subject=f"{name}-{suffix}",
            issuer="https://identity.example.test/realms/aura",
            audience="aura-api",
        )
        for user, name in users.items()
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
        for user, identity in identities.items():
            await c.execute(
                text(
                    "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                    "email_normalized, display_name) VALUES (:id, :i, :s, :e, 'U')"
                ),
                {"id": user, "i": identity.issuer, "s": identity.subject, "e": f"{user}@x.test"},
            )
        await c.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES (:a, :sa, 'A'), (:b, :sb, 'B')"
            ),
            {"a": ta, "b": tb, "sa": f"gr-a-{suffix}", "sb": f"gr-b-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES (:wa, :a, 'main', 'A'), "
                "(:wa2, :a, 'empty', 'A2'), (:wb, :b, 'main', 'B')"
            ),
            {"wa": wa, "wa2": wa2, "wb": wb, "a": ta, "b": tb},
        )
        for user, role, workspace in (
            (owner_id, "owner", wa), (viewer_id, "viewer", wa), (owner_id, "owner", wa2),
            (outsider_id, "owner", wb),
        ):  # fmt: skip
            await c.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :t, :w, :u, 'active', :r)"
                ),
                {
                    "id": uuid4(),
                    "t": ta if workspace != wb else tb,
                    "w": workspace,
                    "u": user,
                    "r": role,
                },
            )
        for product, tenant, workspace, slug in (
            (p1, ta, wa, "p1"), (p2, ta, wa, "p2"), (pb1, tb, wb, "pb1"), (pb2, tb, wb, "pb2"),
        ):  # fmt: skip
            await c.execute(
                text(
                    "INSERT INTO products (id, tenant_id, workspace_id, slug, name, status, "
                    "idempotency_key) VALUES (:id, :t, :w, :s, :s, 'active', :k)"
                ),
                {"id": product, "t": tenant, "w": workspace, "s": slug, "k": f"k-{slug}-{suffix}"},
            )
        await seed_workspace_data(
            c, t=ta, w=wa, p1=p1, p2=p2, owner_id=owner_id, scale=1, tag=f"a{suffix}"
        )
        # Tenant B holds far larger numbers; none of them may appear in tenant A's summary.
        await seed_workspace_data(
            c, t=tb, w=wb, p1=pb1, p2=pb2, owner_id=outsider_id, scale=1000, tag=f"b{suffix}"
        )
    engine = create_async_engine(APP_URL, pool_size=4, max_overflow=0)
    yield Env(
        engine,
        admin,
        ta,
        tb,
        wa,
        wa2,
        wb,
        p1,
        p2,
        identities[owner_id],
        identities[viewer_id],
        identities[outsider_id],
        owner_id,
    )
    async with admin.begin() as c:
        await c.execute(text("DELETE FROM organizations WHERE id IN (:a, :b)"), {"a": ta, "b": tb})
        await c.execute(text("DELETE FROM platform_users WHERE id = ANY(:u)"), {"u": list(users)})
    await engine.dispose()
    await admin.dispose()


async def summary(
    env: Env, identity=None, workspace=None, tenant=None, product=None, start=None, end=None
):
    async with AsyncSession(env.engine) as session:
        return await growth.growth_summary(
            session,
            identity or env.owner,
            tenant or env.ta,
            workspace or env.wa,
            start,
            end,
            product,
        )


def metric(result, key):
    return next(m for m in result["metrics"] if m["key"] == key)


def rate(result, key):
    return next(r for r in result["rates"] if r["key"] == key)


async def test_aggregates_recorded_data_and_marks_untracked(env: Env) -> None:
    result = await summary(env)
    values = {m["key"]: m["value"] for m in result["metrics"]}
    # visitors: stored 4 + 2 (s1) + 100 (s2) + live 2 distinct today; the 60-day-old row is outside the period
    assert values["website_visitors"] == 108 and values["website_pageviews"] == 10 + 5 + 20 + 3
    assert values["tracked_link_clicks"] == 16
    assert values["interested_prospects"] == 2  # c3 is an import, not a signup
    assert (values["leads"], values["qualified_leads"], values["customers_won"]) == (
        3,
        2,
        1,
    )  # old lost lead excluded
    assert values["active_campaigns"] == 1 and values["publications_published"] == 2
    assert (values["ai_requests"], values["ai_tokens_in"], values["ai_tokens_out"]) == (3, 110, 50)
    assert values["ai_cost_estimate_usd"] == pytest.approx(0.012)
    assert (
        metric(result, "ai_cost_estimate_usd")["certain"] is False
    )  # one request is uncertain/unpriced
    assert (
        values["agent_runs_succeeded"],
        values["agent_runs_failed"],
        values["agent_runs_blocked"],
    ) == (2, 1, 1)
    for key in (
        "trial_users",
        "activated_users",
        "paying_customers",
        "retained_customers",
        "revenue",
    ):
        m = metric(result, key)
        assert m["status"] == "not_tracked" and m["value"] is None and m["how_to"]
    assert result["channels"] == [
        {
            "channel": "mastodon",
            "published": 2,
            "observed": 1,
            "engagement_total": 4,
            "engagement_per_post": 4.0,
        }
    ]
    assert rate(result, "signup_rate")["value"] == pytest.approx(2 / 108, abs=1e-4)
    assert rate(result, "win_rate")["value"] == pytest.approx(1 / 3, abs=1e-4)


async def test_product_filter(env: Env) -> None:
    one = await summary(env, product=env.p1)
    values = {m["key"]: m["value"] for m in one["metrics"]}
    assert values["website_visitors"] == 4 + 2 + 2 and values["tracked_link_clicks"] == 7
    assert values["interested_prospects"] == 1
    assert (values["leads"], values["qualified_leads"], values["customers_won"]) == (2, 1, 1)
    assert values["active_campaigns"] == 1
    assert (
        values["agent_runs_succeeded"],
        values["agent_runs_failed"],
        values["agent_runs_blocked"],
    ) == (2, 1, 0)
    assert metric(one, "publications_published")["scope"] == "workspace"
    two = await summary(env, product=env.p2)
    values = {m["key"]: m["value"] for m in two["metrics"]}
    assert values["website_visitors"] == 100 and values["active_campaigns"] == 0
    assert values["agent_runs_blocked"] == 1 and values["interested_prospects"] == 1
    with pytest.raises(growth.AnalyticsError):
        await summary(env, product=uuid4())


async def test_period_filter(env: Env) -> None:
    wide = await summary(env, start=TODAY - timedelta(days=89), end=TODAY)
    values = {m["key"]: m["value"] for m in wide["metrics"]}
    assert values["website_visitors"] == 108 + 50
    assert values["leads"] == 4 and values["ai_requests"] == 4
    assert values["ai_cost_estimate_usd"] == pytest.approx(5.012)
    narrow = await summary(env, start=TODAY - timedelta(days=5), end=TODAY - timedelta(days=4))
    values = {m["key"]: m["value"] for m in narrow["metrics"]}
    assert values["website_visitors"] == 0 and metric(narrow, "website_visitors")["status"] == "ok"
    assert values["ai_requests"] == 0 and values["leads"] == 0
    assert metric(narrow, "ai_cost_estimate_usd")["status"] == "unavailable"
    # tracked-link clicks were recorded yesterday: outside this range
    assert values["tracked_link_clicks"] == 0
    # both numerator and denominator are real, but the denominator is zero: no rate
    for key in ("signup_rate", "win_rate", "qualification_rate"):
        assert rate(narrow, key)["status"] == "unavailable" and rate(narrow, key)["value"] is None
        assert rate(narrow, key)["reason"] == "denominator_zero"
    assert metric(narrow, "website_visitors")["period_from"] == TODAY - timedelta(days=5)
    assert metric(narrow, "active_campaigns")["period_from"] is None  # snapshot
    with pytest.raises(growth.AnalyticsError):
        await summary(env, start=TODAY, end=TODAY - timedelta(days=1))


async def test_empty_workspace_is_not_tracked_never_zero(env: Env) -> None:
    result = await summary(env, workspace=env.wa2)
    for key in (
        "website_visitors",
        "website_pageviews",
        "tracked_link_clicks",
        "interested_prospects",
        "leads",
        "qualified_leads",
        "customers_won",
    ):
        m = metric(result, key)
        assert m["status"] == "not_tracked" and m["value"] is None and m["how_to"], key
    for item in result["rates"]:
        assert (
            item["status"] == "unavailable"
            and item["value"] is None
            and item["reason"] == "source_not_tracked"
        )
    assert result["channels"] == []


async def test_viewer_can_read_and_other_tenant_is_denied(env: Env) -> None:
    viewer = await summary(env, identity=env.viewer)
    assert metric(viewer, "website_visitors")["value"] == 108
    # Another tenant's data never leaks into A's numbers (B scale is 1000x).
    assert all(
        m["value"] is None or m["value"] < 1000 for m in viewer["metrics"] if m["group"] != "ai"
    )
    with pytest.raises(AuthorizationDeniedError):
        await summary(env, identity=env.owner, tenant=env.tb, workspace=env.wb)
    with pytest.raises(AuthorizationDeniedError):
        await summary(env, identity=env.outsider, tenant=env.ta, workspace=env.wa)
    with pytest.raises(AuthorizationDeniedError):  # tenant B's workspace id under tenant A
        await summary(env, identity=env.owner, tenant=env.ta, workspace=env.wb)
    other = await summary(env, identity=env.outsider, tenant=env.tb, workspace=env.wb)
    assert metric(other, "website_visitors")["value"] > 1000
    # B's product ids are unknown to A's scope.
    with pytest.raises(growth.AnalyticsError):
        await summary(env, product=uuid4())


async def test_business_summary_is_platform_admin_only_and_counts_only(env: Env) -> None:
    admin_user = uuid4()
    async with env.admin.begin() as c:
        await c.execute(
            text(
                "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                "email_normalized, display_name) VALUES (:id, 'https://i.test', :s, :e, 'Admin')"
            ),
            {"id": admin_user, "s": f"adm-{admin_user}", "e": f"{admin_user}@x.test"},
        )
        await c.execute(
            text("INSERT INTO platform_admins (id, user_id, role) VALUES (:id, :u, 'readonly')"),
            {"id": uuid4(), "u": admin_user},
        )
    try:
        since = datetime.now(UTC) - timedelta(days=30)
        async with AsyncSession(env.engine) as session:
            data = await admin_service.business_summary(
                session, admin_service.AdminContext(admin_user, "readonly"), since
            )
        assert data["organizations_total"] >= 2 and data["organizations_created_in_period"] >= 2
        assert data["workspaces_total"] >= 3 and data["members_total"] >= 3
        assert set(data) >= {"subscriptions_trial", "subscriptions_with_provider"}
        # A tenant member (not a platform admin) is rejected by the database function itself.
        async with AsyncSession(env.engine) as session:
            with pytest.raises((DBAPIError, Exception)):
                await admin_service.business_summary(
                    session, admin_service.AdminContext(env.owner_id, "readonly"), since
                )
    finally:
        async with env.admin.begin() as c:
            await c.execute(
                text("DELETE FROM platform_admins WHERE user_id = :u"), {"u": admin_user}
            )
            await c.execute(text("DELETE FROM platform_users WHERE id = :u"), {"u": admin_user})
