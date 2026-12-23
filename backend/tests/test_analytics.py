# ruff: noqa: E501, S105, S106, S608
import dataclasses
import json
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.analytics import collector, privacy
from app.analytics.insights import CampaignStat, ChannelStat, build_insights, engagement_of
from app.analytics.script import TRACKING_SCRIPT, snippet
from app.analytics.service import validate_destination
from app.api.routes import analytics_public
from app.core.config import Settings

BROWSER = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36"
KEY = "ak_" + "a" * 24


class FakeRedis:
    def __init__(self, allow: bool = True) -> None:
        self.data: dict[str, str] = {}
        self.allow = allow

    async def get(self, key):
        return self.data.get(key)

    async def set(self, key, value, nx=False, ex=None):
        if nx and key in self.data:
            return None
        self.data[key] = str(value)
        return True

    async def eval(self, *args):
        return [1 if self.allow else 0, 0 if self.allow else 3]

    async def incr(self, key):
        self.data[key] = str(int(self.data.get(key, 0)) + 1)
        return int(self.data[key])

    async def decr(self, key):
        self.data[key] = str(int(self.data[key]) - 1)

    async def expire(self, *_):
        return True

    async def delete(self, key):
        self.data.pop(key, None)


def make_site(status="active"):
    return collector.SiteRef(
        uuid4(), uuid4(), uuid4(), status, ["example.com", "*.example.org"], ["plan"]
    )


@pytest.fixture
def env(monkeypatch):
    site = make_site()
    redis = FakeRedis()
    deps = collector.CollectorDeps(redis, None, Settings())
    state = {"site": site, "ent": {"ok": True, "limit": 2, "period": "p", "used": 0}}

    async def resolve(_deps, _key):
        return state["site"]

    async def entitlement(_deps, _site):
        return state["ent"]

    monkeypatch.setattr(collector, "resolve_site", resolve)
    monkeypatch.setattr(collector, "_load_entitlement", entitlement)
    return deps, state, redis


def body(**overrides):
    payload = {"site_key": KEY, "type": "pageview", "url": "https://example.com/pricing?token=x"}
    payload.update(overrides)
    return json.dumps(payload).encode()


async def run(deps, raw, headers=None, ip="203.0.113.9"):
    base = {"user-agent": BROWSER, "origin": "https://example.com"}
    base.update(headers or {})
    return await collector.evaluate(deps, raw_body=raw, headers=base, client_ip=ip)


def test_script_is_small_and_privacy_aware():
    assert len(TRACKING_SCRIPT.encode()) < 2048
    assert "sendBeacon" in TRACKING_SCRIPT and "pushState" in TRACKING_SCRIPT
    assert "doNotTrack" in TRACKING_SCRIPT and "globalPrivacyControl" in TRACKING_SCRIPT
    assert "cookie" not in TRACKING_SCRIPT and "localStorage" not in TRACKING_SCRIPT
    assert 'data-site="ak_x"' in snippet("https://a.test/", "ak_x")


def test_privacy_helpers():
    assert privacy.ip_prefix("203.0.113.77") == "203.0.113.0"
    assert privacy.ip_prefix("2001:db8:1:2:3:4:5:6") == "2001:db8:1::"
    assert privacy.ip_prefix("garbage") == "unknown"
    site = uuid4()
    same = privacy.visitor_hash("s1", site, "203.0.113.1", BROWSER)
    assert same == privacy.visitor_hash("s1", site, "203.0.113.200", BROWSER)
    assert same != privacy.visitor_hash("s2", site, "203.0.113.1", BROWSER)
    assert same != privacy.visitor_hash("s1", uuid4(), "203.0.113.1", BROWSER)
    assert privacy.is_bot("curl/8.0") and privacy.is_bot(None) and not privacy.is_bot(BROWSER)
    assert privacy.privacy_signal({"dnt": "1"}) and privacy.privacy_signal({"sec-gpc": "1"})
    assert not privacy.privacy_signal({"dnt": "0"})
    assert privacy.clean_path("https://x.test/a/b?token=1#f") == "/a/b"
    assert privacy.clean_path("javascript:alert(1)") is None
    assert privacy.host_allowed("a.example.org", ["*.example.org"])
    assert not privacy.host_allowed("example.org", ["*.example.org"])
    assert not privacy.host_allowed("evil-example.com", ["example.com"])
    assert privacy.clean_props({"plan": "pro", "email": "a@b.c", "x" * 3: 1}, ["plan"]) == {
        "plan": "pro"
    }
    assert privacy.normalize_domains(["Example.COM", "example.com"]) == ["example.com"]
    with pytest.raises(ValueError):
        privacy.normalize_domains(["not a domain"])
    utm = privacy.utm_from("https://x.test/?utm_source=Mastodon&utm_id=abc", {})
    assert utm["utm_source"] == "Mastodon" and utm["utm_id"] == "abc"


@pytest.mark.parametrize(
    "url",
    [
        "javascript:alert(1)",
        "data:text/html,x",
        "ftp://a.test/x",
        "https://u:p@a.test/",
        "http:///x",
    ],
)
def test_destination_rejects_unsafe(url):
    with pytest.raises(ValueError):
        validate_destination(url)


def test_destination_with_utm_keeps_existing_and_adds_id():
    target = collector.LinkTarget(
        uuid4(),
        uuid4(),
        uuid4(),
        "https://a.test/p?utm_source=keep&x=1#h",
        {"utm_source": "mastodon", "utm_campaign": "spring", "utm_medium": None},
        "abcdef12",
    )
    out = collector.destination_with_utm(target)
    assert "utm_source=keep" in out and "utm_source=mastodon" not in out
    assert "utm_campaign=spring" in out and "utm_id=abcdef12" in out and out.endswith("#h")


async def test_collect_accepts_and_strips_query(env):
    deps, _, _ = env
    result = await run(deps, body(referrer="https://news.test/x", utm_campaign="c1"))
    assert result.status == "accepted"
    record = result.record
    assert record.path == "/pricing" and record.referrer_host == "news.test"
    assert record.utm["utm_campaign"] == "c1" and len(record.visitor_hash) == 32


@pytest.mark.parametrize(
    ("headers", "reason"),
    [
        ({"dnt": "1"}, "dnt"),
        ({"sec-gpc": "1"}, "dnt"),
        ({"user-agent": "Googlebot/2.1 (+http://www.google.com/bot.html)"}, "bot"),
        ({"origin": "https://evil.test"}, "domain_mismatch"),
    ],
)
async def test_collect_drops(env, headers, reason):
    deps, _, _ = env
    result = await run(deps, body(), headers)
    assert (result.status, result.reason) == ("dropped", reason)


async def test_collect_domain_and_unknown_site(env):
    deps, state, _ = env
    assert (await run(deps, body(url="https://evil.test/"))).reason == "domain_mismatch"
    state["site"] = None
    assert (await run(deps, body())).reason == "unknown_site"
    state["site"] = make_site("paused")
    assert (await run(deps, body())).reason == "paused"


async def test_collect_validation_errors(env):
    deps, _, _ = env
    for raw in (b"{", b"[]", body(type="x"), body(site_key="bad"), body(type="event")):
        with pytest.raises(collector.InvalidPayloadError):
            await run(deps, raw)


async def test_collect_rate_limited_and_quota_fail_closed(env):
    deps, state, redis = env
    assert (await run(deps, body())).status == "accepted"
    assert (await run(deps, body())).status == "accepted"
    third = await run(deps, body())  # limit is 2 per period
    assert (third.status, third.reason) == ("dropped", "quota")
    state["ent"] = {"ok": False}
    assert (await run(deps, body())).reason == "quota"
    redis.allow = False
    assert (await run(deps, body())).status == "rate_limited"


async def test_collect_fails_closed_when_valkey_down(env):
    deps, _, redis = env

    async def boom(*_a, **_k):
        raise OSError("down")

    redis.set = boom
    assert (await run(deps, body())).reason == "unavailable"


def make_client(env_deps, stored):
    app = FastAPI()
    app.include_router(analytics_public.router, prefix="/api/v1")
    app.include_router(analytics_public.redirect_router)
    app.dependency_overrides[analytics_public.get_collector_deps] = lambda: env_deps

    async def store(_deps, record):
        stored.append(record)
        return True

    return app, store


def test_public_routes(env, monkeypatch):
    deps, _, _ = env
    stored: list = []
    app, store = make_client(deps, stored)
    monkeypatch.setattr(analytics_public, "store_event", store)
    client = TestClient(app)
    headers = {"user-agent": BROWSER, "origin": "https://example.com"}
    ok = client.post("/api/v1/public/collect", content=body(), headers=headers)
    assert ok.status_code == 202 and ok.json() == {"status": "accepted"} and len(stored) == 1
    dnt = client.post("/api/v1/public/collect", content=body(), headers={**headers, "DNT": "1"})
    assert dnt.status_code == 202 and dnt.json() == {"status": "dropped"} and len(stored) == 1
    big = client.post("/api/v1/public/collect", content=b"x" * 5000, headers=headers)
    assert big.status_code == 413
    assert client.post("/api/v1/public/collect", content=b"{", headers=headers).status_code == 422
    script = client.get("/api/v1/public/aura.js")
    assert script.status_code == 200 and "javascript" in script.headers["content-type"]
    assert script.headers["cross-origin-resource-policy"] == "cross-origin"


def test_redirect_route(env, monkeypatch):
    deps, _, _ = env
    deps = dataclasses.replace(deps, settings=Settings(_env_file=None, rate_limit_enabled=True))
    clicks: list = []
    target = collector.LinkTarget(
        uuid4(), uuid4(), uuid4(), "https://dest.test/x", {"utm_source": "bluesky"}, "abcdef12"
    )

    async def resolve(_deps, slug):
        return target if slug == "abcdef12" else None

    async def record(_deps, tgt, headers, ip):
        clicks.append(tgt.link_id)

    monkeypatch.setattr(analytics_public, "resolve_link", resolve)
    monkeypatch.setattr(analytics_public, "record_click", record)
    app, _ = make_client(deps, [])
    client = TestClient(app, follow_redirects=False)
    found = client.get("/l/abcdef12")
    assert found.status_code == 302
    assert found.headers["location"] == "https://dest.test/x?utm_source=bluesky&utm_id=abcdef12"
    assert clicks == [target.link_id]
    assert client.head("/l/abcdef12").status_code == 302 and len(clicks) == 1
    assert client.get("/l/unknown99").status_code == 404
    assert client.get("/l/!!").status_code == 404

    # Per-IP throttle: exhausted bucket -> 429 with Retry-After and no click recorded.
    deps.redis.allow = False
    clicks.clear()
    limited = client.get("/l/abcdef12")
    assert limited.status_code == 429 and limited.headers["retry-after"] == "3" and not clicks

    # Valkey outage fails open for the safe-method redirect (same policy as the read API).
    async def down(*_a):
        raise OSError("down")

    deps.redis.eval = down
    assert client.get("/l/abcdef12").status_code == 302


def test_insights_thresholds_and_numbers():
    sparse = build_insights([ChannelStat("mastodon", 2, 2, 10, 5.0)], [])
    assert {i.status for i in sparse} == {"insufficient_data"}
    channels = [
        ChannelStat("bluesky", 5, 4, 80, 20.0, 30, 40, True),
        ChannelStat("mastodon", 5, 3, 30, 10.0, 25, 20, True),
    ]
    campaigns = [CampaignStat("spring", 30, 50), CampaignStat("autumn", 5, 10)]
    by_id = {i.id: i for i in build_insights(channels, campaigns)}
    assert all(i.status == "ok" for i in by_id.values())
    assert "20.0" in by_id["engagement_by_channel"].statement and "2.00x" in (
        by_id["engagement_by_channel"].statement
    )
    assert by_id["top_campaign"].numbers["spring"] == {"visits": 50, "clicks": 30}
    assert engagement_of({"likes": 2, "reposts": 1}) == 3 and engagement_of({}) is None
