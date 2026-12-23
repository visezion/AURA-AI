"""Live-PostgreSQL tests: per-agent performance scorecards (metrics, linkage, tenant isolation).

Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set. Reuses the two
tenant world fixture of test_postgres_oversight. Run with AURA_RATE_LIMIT_ENABLED=false.
"""
# ruff: noqa: S105, S106, F811 - fixed fake credentials for a disposable test database.

import json
from uuid import UUID, uuid4

import pytest
from test_postgres_oversight import APP_DATABASE_URL, World, _run, world  # noqa: F401

pytestmark = pytest.mark.skipif(not APP_DATABASE_URL, reason="PostgreSQL URLs are not configured")


async def _gateway_request(env: World, *, tenant=None, workspace=None, model="llama3",
                           tin=100, tout=50, cost=None, certain=False) -> UUID:  # fmt: skip
    request_id = uuid4()
    await env.sql(
        "INSERT INTO ai_requests (id, tenant_id, workspace_id, actor_user_id, idempotency_key, "
        "request_hash, prompt_hash, agent_key, task_class, data_classification, outcome, "
        "connector_type, model, input_tokens, output_tokens, cost_estimate_usd, cost_certain) "
        "VALUES (:id, :t, :w, :u, :k, 'h', 'h', 'content.writer', 'content_generation', "
        "'internal', 'succeeded', 'ollama', :model, :tin, :tout, :cost, :certain)",
        id=request_id, t=tenant or env.ta, w=workspace or env.wa, u=env.users["owner_a"],
        k=f"req-{request_id}", model=model, tin=tin, tout=tout, cost=cost, certain=certain,
    )  # fmt: skip
    return request_id


async def _link_requests(env: World, run_id: UUID, *request_ids: UUID) -> None:
    ids = json.dumps([str(r) for r in request_ids])
    await env.sql(
        "UPDATE agent_runs SET gateway_request_ids = CAST(:ids AS jsonb) WHERE id = :id",
        ids=ids, id=run_id,
    )  # fmt: skip


async def _asset(env: World, run_id: UUID, qa: str, checks: list[tuple[str, str]],
                 decision: str | None = None, *, tenant=None, workspace=None, product=None,
                 published: bool = False) -> UUID:  # fmt: skip
    tenant, workspace = tenant or env.ta, workspace or env.wa
    asset, version = uuid4(), uuid4()
    await env.sql(
        "INSERT INTO content_assets (id, tenant_id, workspace_id, product_id, channel, format, "
        "title, created_by_run, published_at) VALUES (:id, :t, :w, :p, 'blog', 'article', 't', "
        ":r, CASE WHEN :pub THEN now() END)",
        id=asset, t=tenant, w=workspace, p=product or env.pa, r=run_id, pub=published,
    )  # fmt: skip
    await env.sql(
        "INSERT INTO content_versions (id, tenant_id, workspace_id, asset_id, number, body, "
        "author_type, body_hash, normalized_hash) VALUES (:id, :t, :w, :a, 1, 'b', 'agent', "
        "'h', 'h')",
        id=version, t=tenant, w=workspace, a=asset,
    )  # fmt: skip
    await env.sql(
        "INSERT INTO content_qa_results (id, tenant_id, workspace_id, version_id, status, "
        "checks, policy_version) VALUES (:id, :t, :w, :v, :s, CAST(:c AS jsonb), 'p')",
        id=uuid4(), t=tenant, w=workspace, v=version, s=qa,
        c=json.dumps([{"key": k, "status": s, "message": "m"} for k, s in checks]),
    )  # fmt: skip
    if decision:
        await env.sql(
            "INSERT INTO approvals (id, tenant_id, workspace_id, asset_id, version_id, decision, "
            "actor_user_id, actor_display) VALUES (:id, :t, :w, :a, :v, :d, :u, 'x')",
            id=uuid4(), t=tenant, w=workspace, a=asset, v=version, d=decision,
            u=env.users["owner_a"],
        )  # fmt: skip
    return asset


@pytest.mark.asyncio
async def test_scorecards_from_recorded_data(world: World) -> None:
    runs = [await _run(world, age_minutes=10 + i) for i in range(4)]
    await world.sql(
        "UPDATE agent_runs SET started_at = finished_at - interval '60 seconds' WHERE id = :id",
        id=runs[0],
    )
    for _ in range(3):
        await _run(world, status="failed", error="context_window_exceeded", age_minutes=5)
    await _run(world, status="blocked", error="emergency_stop", age_minutes=5)
    await world.sql(  # unfinished: in progress, excluded from rates
        "INSERT INTO agent_runs (id, tenant_id, workspace_id, agent_key, profile_version, "
        "product_id, input, status, requested_by_user_id, requester_issuer, requester_subject, "
        "idempotency_key) VALUES (:id, :t, :w, 'content.writer', 1, :p, '{}'::jsonb, 'running', "
        ":u, 'i', 's', :k)",
        id=uuid4(), t=world.ta, w=world.wa, p=world.pa, u=world.users["owner_a"], k=f"k-{uuid4()}",
    )  # fmt: skip
    for _ in range(2):  # previous period: both succeeded
        await _run(world, age_minutes=60 * 24 * 40)
    req1 = await _gateway_request(world, tin=100, tout=50, cost=0.5, certain=True)
    req2 = await _gateway_request(world, model="other", tin=10, tout=5, cost=None)
    await _link_requests(world, runs[0], req1, req2)
    await _asset(world, runs[0], "fail", [("claims_evidence", "fail"), ("links", "warn")],
                 "rejected", published=True)  # fmt: skip
    await _asset(world, runs[1], "pass", [("length", "pass")], "approved")
    await _asset(world, runs[2], "warn", [("claims_evidence", "warn")])
    await _run(world, agent="research.analyst")

    response = await world.get("/agent-performance?days=30", user="viewer_a")
    assert response.status_code == 200, response.text
    cards = {c["agent_key"]: c for c in response.json()["agents"]}
    w = cards["content.writer"]
    assert (w["runs"], w["finished"], w["succeeded"], w["failed"], w["blocked"]) == (9, 8, 4, 3, 1)
    assert w["in_progress"] == 1
    assert w["completion_rate"] == 0.5 and w["failure_rate"] == 0.375 and w["blocked_rate"] == 0.125
    assert {e["key"]: e["count"] for e in w["top_error_codes"]} == {
        "context_window_exceeded": 3, "emergency_stop": 1,
    }  # fmt: skip
    assert w["p90_seconds"] >= w["median_seconds"] >= 0
    assert w["consumption"]["input_tokens"] == 110 and w["consumption"]["output_tokens"] == 55
    assert w["consumption"]["requests"] == 2 and w["consumption"]["requests_without_cost"] == 1
    assert w["consumption"]["cost_certain"] is False
    assert {m["model"] for m in w["consumption"]["mix"]} == {"llama3", "other"}
    assert w["qa"]["evaluated"] == 3 and w["qa"]["failed"] == 1 and w["qa"]["warned"] == 1
    assert w["qa"]["top_reasons"][0] == {"key": "claims_evidence", "count": 2}
    assert w["human"] == {"approved": 1, "rejected": 1, "awaiting_decision": 1}
    assert w["downstream"] == {"published_assets": 1, "tracked_clicks": None}
    assert w["trend"]["previous_runs"] == 2 and w["trend"]["completion_rate"]["previous"] == 1.0
    assert w["trend"]["completion_rate"]["delta"] == -0.5
    rules = {s["rule"] for s in w["suggestions"]}
    assert {"repeated_error", "low_completion", "declining_completion"} <= rules
    repeated = next(s for s in w["suggestions"] if s["rule"] == "repeated_error")
    assert "raise the model context" in repeated["text"]

    r = cards["research.analyst"]
    assert r["runs"] == 1 and r["consumption"] is None and r["qa"] is None
    assert r["human"] is None and r["downstream"] is None and r["suggestions"] == []

    wide = (await world.get("/agent-performance?days=90")).json()["agents"]
    assert {c["agent_key"]: c for c in wide}["content.writer"]["runs"] == 11
    assert (await world.get("/agent-performance?days=91")).status_code == 422
    assert (await world.get(f"/agent-performance?product_id={uuid4()}")).json()["agents"] == []


@pytest.mark.asyncio
async def test_clicks_need_a_real_tracked_link(world: World) -> None:
    run = await _run(world)
    asset = await _asset(world, run, "pass", [("length", "pass")], "approved")
    connection, publication = uuid4(), uuid4()
    await world.sql(
        "INSERT INTO channel_connections (id, tenant_id, workspace_id, provider, display_name, "
        "account_handle, account_id, instance_url, created_by) VALUES (:id, :t, :w, 'mastodon', "
        "'d', 'h', 'acct', 'https://m.example.test', :u)",
        id=connection, t=world.ta, w=world.wa, u=world.users["owner_a"],
    )  # fmt: skip
    await world.sql(
        "INSERT INTO publications (id, tenant_id, workspace_id, content_asset_id, "
        "content_version_id, channel_connection_id, status, created_by, idempotency_key) VALUES "
        "(:id, :t, :w, :a, :v, :c, 'published', :u, :k)",
        id=publication, t=world.ta, w=world.wa, a=asset, v=uuid4(), c=connection,
        u=world.users["owner_a"], k=f"pub-{publication}",
    )  # fmt: skip
    first = (await world.get("/agent-performance")).json()["agents"][0]["downstream"]
    assert first == {"published_assets": 1, "tracked_clicks": None}
    link = uuid4()
    await world.sql(
        "INSERT INTO tracked_links (id, tenant_id, workspace_id, publication_id, slug, "
        "destination_url, idempotency_key, created_by) VALUES (:id, :t, :w, :p, :s, "
        "'https://example.test', :k, :u)",
        id=link, t=world.ta, w=world.wa, p=publication, s=uuid4().hex[:12], k=f"l-{link}",
        u=world.users["owner_a"],
    )  # fmt: skip
    for _ in range(3):
        await world.sql(
            "INSERT INTO tracked_link_clicks (tenant_id, workspace_id, link_id) "
            "VALUES (:t, :w, :l)",
            t=world.ta, w=world.wa, l=link,
        )  # fmt: skip
    second = (await world.get("/agent-performance")).json()["agents"][0]["downstream"]
    assert second == {"published_assets": 1, "tracked_clicks": 3}


@pytest.mark.asyncio
async def test_cross_tenant_denial_and_roles(world: World) -> None:
    run_a = await _run(world, status="failed", error="only_a_code")
    req_a = await _gateway_request(world, tin=7, tout=3)
    await _asset(world, run_a, "fail", [("banned_patterns", "fail")], "rejected")
    run_b = await _run(
        world, tenant=world.tb, workspace=world.wb, product=world.pb, status="failed",
        error="only_b_code",
    )  # fmt: skip
    req_b = await _gateway_request(world, tenant=world.tb, workspace=world.wb, tin=9999, tout=9999)
    await _link_requests(world, run_b, req_b)
    await _asset(world, run_b, "pass", [], "approved", tenant=world.tb, workspace=world.wb,
                 product=world.pb)  # fmt: skip
    # A's run also references B's request id: the tenant-scoped join must not pick it up.
    await _link_requests(world, run_a, req_a, req_b)

    a = (await world.get("/agent-performance", user="viewer_a")).json()["agents"]
    assert len(a) == 1 and a[0]["runs"] == 1
    assert [e["key"] for e in a[0]["top_error_codes"]] == ["only_a_code"]
    assert a[0]["consumption"]["input_tokens"] == 7
    assert a[0]["qa"]["evaluated"] == 1 and a[0]["human"]["approved"] == 0
    own_b = (
        await world.get("/agent-performance", user="owner_b", tenant=world.tb, workspace=world.wb)
    ).json()["agents"]
    assert own_b[0]["runs"] == 1 and own_b[0]["top_error_codes"][0]["key"] == "only_b_code"
    assert own_b[0]["consumption"]["input_tokens"] == 9999
    assert (await world.get("/agent-performance", user="owner_b")).status_code == 403
    mixed = await world.get(
        "/agent-performance", user="owner_b", tenant=world.ta, workspace=world.wb
    )
    assert mixed.status_code == 403
    leak = (await world.get(f"/agent-performance?product_id={world.pb}")).json()
    assert leak["agents"] == []
    for user in ("viewer_a", "operator_a", "admin_a", "owner_a"):
        assert (await world.get("/agent-performance", user=user)).status_code == 200
