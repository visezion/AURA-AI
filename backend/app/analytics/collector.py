"""Unauthenticated collector and tracked-link redirect logic.

The caller never supplies a tenant: the site key / link slug is resolved through narrow
SECURITY DEFINER functions and every write then happens in a tenant transaction for the resolved
scope. Every failure path drops the event (fail closed) and never errors to the visitor.
"""

import json
import logging
import secrets
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from typing import Any
from uuid import UUID

from redis.asyncio import Redis
from redis.exceptions import RedisError
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.analytics import privacy
from app.core.cache import platform_key, tenant_key, tenant_only_key
from app.core.config import Settings
from app.core.metrics import ANALYTICS_EVENTS
from app.core.ratelimit import BUCKET_SCRIPT
from app.core.tenancy import RUNTIME_DATABASE_ROLE, tenant_transaction

logger = logging.getLogger("aura.analytics")

EVENTS_ENTITLEMENT = "analytics.events.monthly"
SITE_CACHE_SECONDS = 60
NEGATIVE_CACHE_SECONDS = 30
ENTITLEMENT_CACHE_SECONDS = 300
SALT_TTL_SECONDS = 2 * 24 * 3600
DROP_COUNTER_TTL_SECONDS = 4 * 24 * 3600


class InvalidPayloadError(ValueError):
    """The request body is malformed (the only collector failure surfaced to the client)."""


@dataclass(frozen=True)
class CollectorDeps:
    redis: Redis
    session_factory: async_sessionmaker[AsyncSession]
    settings: Settings


@dataclass(frozen=True)
class SiteRef:
    site_id: UUID
    tenant_id: UUID
    workspace_id: UUID
    status: str
    domains: list[str]
    props_allowlist: list[str]


@dataclass(frozen=True)
class EventRecord:
    tenant_id: UUID
    workspace_id: UUID
    site_id: UUID
    event_type: str
    name: str | None
    path: str
    referrer_host: str | None
    utm: Mapping[str, str | None]
    props: dict[str, Any] | None
    visitor_hash: str


@dataclass(frozen=True)
class CollectResult:
    status: str  # accepted | dropped | rate_limited
    reason: str
    record: EventRecord | None = None
    retry_after: int = 0
    extra: dict[str, Any] = field(default_factory=dict)


def _today() -> date:
    return datetime.now(UTC).date()


# --- Valkey helpers -------------------------------------------------------------------------


async def daily_salt(redis: Redis, day: date | None = None) -> str:
    """Per-day random salt shared by all workers; it expires, so old hashes cannot be rebuilt."""
    key = platform_key("ana-salt", (day or _today()).isoformat())
    await redis.set(key, secrets.token_hex(16), nx=True, ex=SALT_TTL_SECONDS)
    value = await redis.get(key)
    if not value:
        raise RedisError("salt unavailable")
    return value


async def bucket(redis: Redis, key: str, per_minute: int) -> tuple[bool, int]:
    allowed, retry = await redis.eval(  # type: ignore[misc]
        BUCKET_SCRIPT, 1, platform_key("ana-rl", key), per_minute, per_minute / 60.0, 1
    )
    return bool(allowed), int(retry)


# --- public lookups (SECURITY DEFINER; no tenant context exists yet) ---------------------------


async def _public_query(
    session_factory: async_sessionmaker[AsyncSession], sql: str, params: dict[str, Any]
) -> Any:
    async with session_factory() as session, session.begin():
        await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
        return (await session.execute(text(sql), params)).one_or_none()


async def resolve_site(deps: CollectorDeps, site_key: str) -> SiteRef | None:
    cache_key = platform_key("ana-site", site_key)
    cached = await deps.redis.get(cache_key)
    if cached is not None:
        data = json.loads(cached)
        return (
            SiteRef(
                **{
                    **data,
                    "site_id": UUID(data["site_id"]),
                    "tenant_id": UUID(data["tenant_id"]),
                    "workspace_id": UUID(data["workspace_id"]),
                }
            )
            if data
            else None
        )
    row = await _public_query(
        deps.session_factory,
        "SELECT * FROM analytics_resolve_site(:site_key)",
        {"site_key": site_key},
    )
    if row is None:
        await deps.redis.set(cache_key, "null", ex=NEGATIVE_CACHE_SECONDS)
        return None
    site = SiteRef(
        site_id=row.site_id,
        tenant_id=row.tenant_id,
        workspace_id=row.workspace_id,
        status=row.status,
        domains=list(row.domains),
        props_allowlist=list(row.props_allowlist),
    )
    payload = {
        "site_id": str(site.site_id),
        "tenant_id": str(site.tenant_id),
        "workspace_id": str(site.workspace_id),
        "status": site.status,
        "domains": site.domains,
        "props_allowlist": site.props_allowlist,
    }
    await deps.redis.set(cache_key, json.dumps(payload), ex=SITE_CACHE_SECONDS)
    return site


async def invalidate_site_cache(redis: Redis, site_key: str) -> None:
    try:
        await redis.delete(platform_key("ana-site", site_key))
    except (RedisError, OSError):
        logger.warning("analytics site cache invalidation failed")


async def invalidate_link_cache(redis: Redis, slug: str) -> None:
    try:
        await redis.delete(platform_key("ana-link", slug))
    except (RedisError, OSError):
        logger.warning("analytics link cache invalidation failed")


# --- entitlement gate -------------------------------------------------------------------------


async def _load_entitlement(deps: CollectorDeps, site: SiteRef) -> dict[str, Any]:
    """Current-period allowance for ``analytics.events.monthly``; closed when unknown."""
    async with deps.session_factory() as session:
        async with tenant_transaction(session, site.tenant_id, site.workspace_id):
            workspace = (
                await session.execute(
                    text(
                        "SELECT 1 FROM workspaces WHERE id = :w AND tenant_id = :t "
                        "AND status = 'active'"
                    ),
                    {"w": site.workspace_id, "t": site.tenant_id},
                )
            ).first()
            subscription = (
                await session.execute(
                    text(
                        "SELECT plan_version_id, current_period_start FROM subscriptions "
                        "WHERE tenant_id = :t AND status IN ('trial', 'active', 'grace') "
                        "AND current_period_start <= now() AND current_period_end > now()"
                    ),
                    {"t": site.tenant_id},
                )
            ).first()
            if workspace is None or subscription is None:
                return {"ok": False, "reason": "subscription_inactive"}
            entitlement = (
                await session.execute(
                    text(
                        "SELECT COALESCE(o.enabled_override, p.enabled) AS enabled, "
                        "COALESCE(o.limit_mode, p.limit_mode)::text AS limit_mode, "
                        "CASE WHEN o.limit_mode IS NULL THEN p.limit_value "
                        "ELSE o.limit_value END AS limit_value "
                        "FROM plan_entitlements p LEFT JOIN entitlement_overrides o "
                        "ON o.tenant_id = :t AND o.entitlement_key = p.entitlement_key "
                        "WHERE p.plan_version_id = :pv AND p.entitlement_key = :key"
                    ),
                    {
                        "t": site.tenant_id,
                        "pv": subscription.plan_version_id,
                        "key": EVENTS_ENTITLEMENT,
                    },
                )
            ).first()
            if entitlement is None or not entitlement.enabled:
                return {"ok": False, "reason": "entitlement_disabled"}
            period_start = subscription.current_period_start
            used = (
                await session.execute(
                    text(
                        "SELECT COALESCE((SELECT SUM(quantity) FROM usage_events "
                        "WHERE tenant_id = :t AND entitlement_key = :key "
                        "AND occurred_at >= :ps), 0) + COALESCE((SELECT count(*) "
                        "FROM analytics_events e JOIN analytics_sites s ON s.id = e.site_id "
                        "AND s.tenant_id = e.tenant_id WHERE e.tenant_id = :t "
                        "AND e.occurred_at >= :ps "
                        "AND e.occurred_at > COALESCE(s.metered_through, :ps)), 0)"
                    ),
                    {"t": site.tenant_id, "key": EVENTS_ENTITLEMENT, "ps": period_start},
                )
            ).scalar_one()
            limit = entitlement.limit_value if entitlement.limit_mode == "finite" else None
            return {
                "ok": True,
                "limit": None if limit is None else int(limit),
                "period": period_start.strftime("%Y%m%d%H%M"),
                "used": int(used),
            }


async def quota_allows(deps: CollectorDeps, site: SiteRef) -> tuple[bool, str]:
    """Reserve one event of allowance. Any uncertainty (Valkey, DB) fails closed."""
    cache_key = tenant_only_key(site.tenant_id, "ana-ent", "current")
    cached = await deps.redis.get(cache_key)
    if cached is None:
        info = await _load_entitlement(deps, site)
        ttl = ENTITLEMENT_CACHE_SECONDS if info["ok"] else NEGATIVE_CACHE_SECONDS
        await deps.redis.set(cache_key, json.dumps(info), ex=ttl)
    else:
        info = json.loads(cached)
    if not info["ok"]:
        return False, "quota"
    if info["limit"] is None:
        return True, "ok"
    counter = tenant_only_key(site.tenant_id, "ana-count", info["period"])
    # Seed once from durable usage so a Valkey restart cannot hand out a fresh allowance.
    await deps.redis.set(counter, info["used"], nx=True, ex=45 * 24 * 3600)
    count = await deps.redis.incr(counter)
    if count > info["limit"]:
        await deps.redis.decr(counter)
        return False, "quota"
    return True, "ok"


async def count_dropped(deps: CollectorDeps, site: SiteRef) -> None:
    key = tenant_key(
        site.tenant_id, site.workspace_id, "ana-drop", f"{site.site_id}-{_today().isoformat()}"
    )
    try:
        await deps.redis.incr(key)
        await deps.redis.expire(key, DROP_COUNTER_TTL_SECONDS)
    except (RedisError, OSError):
        logger.warning("analytics drop counter unavailable")


# --- collector --------------------------------------------------------------------------------


def parse_payload(raw: bytes) -> dict[str, Any]:
    try:
        body = json.loads(raw)
    except (ValueError, UnicodeDecodeError) as exc:
        raise InvalidPayloadError("invalid_json") from exc
    if not isinstance(body, dict):
        raise InvalidPayloadError("invalid_body")
    site_key = body.get("site_key")
    if not isinstance(site_key, str) or not privacy.SITE_KEY_PATTERN.fullmatch(site_key):
        raise InvalidPayloadError("invalid_site_key")
    if body.get("type") not in ("pageview", "event"):
        raise InvalidPayloadError("invalid_type")
    url = body.get("url")
    if not isinstance(url, str) or not 8 <= len(url) <= 2048:
        raise InvalidPayloadError("invalid_url")
    if body["type"] == "event":
        name = body.get("name")
        if not isinstance(name, str) or not privacy.EVENT_NAME_PATTERN.fullmatch(name):
            raise InvalidPayloadError("invalid_name")
    referrer = body.get("referrer")
    if referrer is not None and (not isinstance(referrer, str) or len(referrer) > 2048):
        raise InvalidPayloadError("invalid_referrer")
    return body


async def evaluate(
    deps: CollectorDeps, *, raw_body: bytes, headers: Mapping[str, str], client_ip: str
) -> CollectResult:
    """Run every gate and return the accepted record or a dropped outcome. Never writes events."""
    settings = deps.settings
    if privacy.privacy_signal(headers):
        return CollectResult("dropped", "dnt")
    user_agent = headers.get("user-agent")
    if privacy.is_bot(user_agent):
        return CollectResult("dropped", "bot")
    body = parse_payload(raw_body)
    try:
        salt = await daily_salt(deps.redis)
        subject = privacy.ip_digest(salt, client_ip)
        allowed, retry = await bucket(
            deps.redis, f"ip-{subject}", settings.analytics_rate_ip_per_minute
        )
        if not allowed:
            return CollectResult("rate_limited", "rate_limited", retry_after=retry)
        site = await resolve_site(deps, body["site_key"])
        if site is None:
            return CollectResult("dropped", "unknown_site")
        if site.status != "active":
            return CollectResult("dropped", "paused")
        url_hostname = privacy.url_host(body["url"])
        origin = headers.get("origin")
        if not privacy.host_allowed(url_hostname, site.domains) or (
            origin is not None
            and not privacy.host_allowed(privacy.origin_host(origin), site.domains)
        ):
            return CollectResult("dropped", "domain_mismatch")
        path = privacy.clean_path(body["url"])
        if path is None:
            return CollectResult("dropped", "invalid_url")
        for key, limit in (
            (f"site-{site.site_id}-{subject}", settings.analytics_rate_ip_site_per_minute),
            (f"site-{site.site_id}", settings.analytics_rate_site_per_minute),
        ):
            allowed, retry = await bucket(deps.redis, key, limit)
            if not allowed:
                return CollectResult("rate_limited", "rate_limited", retry_after=retry)
        permitted, reason = await quota_allows(deps, site)
        if not permitted:
            await count_dropped(deps, site)
            return CollectResult("dropped", reason)
    except (RedisError, OSError):
        logger.warning("analytics collector dependency unavailable; event dropped")
        return CollectResult("dropped", "unavailable")
    except Exception:
        logger.exception("analytics collector failed; event dropped")
        return CollectResult("dropped", "unavailable")
    record = EventRecord(
        tenant_id=site.tenant_id,
        workspace_id=site.workspace_id,
        site_id=site.site_id,
        event_type=body["type"],
        name=body.get("name") if body["type"] == "event" else None,
        path=path,
        referrer_host=privacy.referrer_host(body.get("referrer"), site.domains),
        utm=privacy.utm_from(body["url"], body),
        props=privacy.clean_props(body.get("props"), site.props_allowlist),
        visitor_hash=privacy.visitor_hash(salt, site.site_id, client_ip, user_agent),
    )
    return CollectResult("accepted", "accepted", record=record)


async def store_event(deps: CollectorDeps, record: EventRecord) -> bool:
    """Persist one accepted event under the resolved tenant scope; failures are dropped."""
    try:
        async with deps.session_factory() as session:
            async with tenant_transaction(session, record.tenant_id, record.workspace_id):
                await session.execute(
                    text(
                        "INSERT INTO analytics_events (tenant_id, workspace_id, site_id, "
                        "event_type, name, path, referrer_host, utm_source, utm_medium, "
                        "utm_campaign, utm_content, utm_term, utm_id, props, visitor_hash) "
                        "VALUES (:tenant_id, :workspace_id, :site_id, :event_type, :name, :path, "
                        ":referrer_host, :utm_source, :utm_medium, :utm_campaign, :utm_content, "
                        ":utm_term, :utm_id, CAST(:props AS jsonb), :visitor_hash)"
                    ),
                    {
                        "tenant_id": record.tenant_id,
                        "workspace_id": record.workspace_id,
                        "site_id": record.site_id,
                        "event_type": record.event_type,
                        "name": record.name,
                        "path": record.path,
                        "referrer_host": record.referrer_host,
                        **record.utm,
                        "props": json.dumps(record.props) if record.props else None,
                        "visitor_hash": record.visitor_hash,
                    },
                )
    except Exception:
        ANALYTICS_EVENTS.labels("store_failed").inc()
        logger.exception("analytics event store failed")
        return False
    ANALYTICS_EVENTS.labels("accepted").inc()
    return True


# --- tracked links ----------------------------------------------------------------------------


@dataclass(frozen=True)
class LinkTarget:
    link_id: UUID
    tenant_id: UUID
    workspace_id: UUID
    destination_url: str
    utm: dict[str, str | None]
    slug: str


async def resolve_link(deps: CollectorDeps, slug: str) -> LinkTarget | None:
    cache_key = platform_key("ana-link", slug)
    try:
        cached = await deps.redis.get(cache_key)
    except (RedisError, OSError):
        cached = None
    if cached is not None:
        data = json.loads(cached)
        if not data:
            return None
        return LinkTarget(
            UUID(data["link_id"]),
            UUID(data["tenant_id"]),
            UUID(data["workspace_id"]),
            data["destination_url"],
            data["utm"],
            slug,
        )
    row = await _public_query(
        deps.session_factory, "SELECT * FROM analytics_resolve_link(:slug)", {"slug": slug}
    )
    target: LinkTarget | None = None
    if row is not None and row.status == "active":
        target = LinkTarget(
            row.link_id,
            row.tenant_id,
            row.workspace_id,
            row.destination_url,
            {name: getattr(row, name) for name in privacy.UTM_FIELDS if name != "utm_id"},
            slug,
        )
    payload = (
        "null"
        if target is None
        else json.dumps(
            {
                "link_id": str(target.link_id),
                "tenant_id": str(target.tenant_id),
                "workspace_id": str(target.workspace_id),
                "destination_url": target.destination_url,
                "utm": target.utm,
            }
        )
    )
    try:
        await deps.redis.set(
            cache_key, payload, ex=SITE_CACHE_SECONDS if target else NEGATIVE_CACHE_SECONDS
        )
    except (RedisError, OSError):
        pass
    return target


def destination_with_utm(target: LinkTarget) -> str:
    """Destination plus the link's UTM parameters and ``utm_id=<slug>`` for exact attribution.

    Parameters already present on the destination win, so a link never overwrites a deliberate
    value. Only http(s) destinations ever reach this function (enforced on write and by a CHECK).
    """
    from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

    parts = urlsplit(target.destination_url)
    existing = parse_qsl(parts.query, keep_blank_values=True)
    present = {key for key, _ in existing}
    extra = [
        (name, value)
        for name, value in (*target.utm.items(), ("utm_id", target.slug))
        if value and name not in present
    ]
    query = urlencode([*existing, *extra])
    return urlunsplit((parts.scheme, parts.netloc, parts.path, query, parts.fragment))


async def record_click(
    deps: CollectorDeps, target: LinkTarget, headers: Mapping[str, str], client_ip: str
) -> str:
    """Count a click without ever affecting the redirect. Returns the outcome label."""
    user_agent = headers.get("user-agent")
    if privacy.is_bot(user_agent):
        return "bot"
    try:
        salt = await daily_salt(deps.redis)
        subject = privacy.ip_digest(salt, client_ip)
        allowed, _ = await bucket(
            deps.redis,
            f"link-{target.link_id}-{subject}",
            deps.settings.analytics_link_rate_per_minute,
        )
        if not allowed:
            return "rate_limited"
        # DNT/GPC: count the click anonymously (no visitor hash, no referrer).
        anonymous = privacy.privacy_signal(headers)
        visitor = (
            None if anonymous else privacy.visitor_hash(salt, target.link_id, client_ip, user_agent)
        )
        referrer = None if anonymous else privacy.url_host(headers.get("referer"))
        async with deps.session_factory() as session:
            async with tenant_transaction(session, target.tenant_id, target.workspace_id):
                await session.execute(
                    text(
                        "INSERT INTO tracked_link_clicks (tenant_id, workspace_id, link_id, "
                        "visitor_hash, referrer_host) VALUES (:t, :w, :l, :v, :r)"
                    ),
                    {
                        "t": target.tenant_id,
                        "w": target.workspace_id,
                        "l": target.link_id,
                        "v": visitor,
                        "r": referrer[:255] if referrer else None,
                    },
                )
        return "counted"
    except Exception:
        logger.warning("tracked link click not recorded")
        return "error"
