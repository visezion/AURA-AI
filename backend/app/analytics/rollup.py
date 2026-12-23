"""Aggregation, metering and retention for first-party analytics.

Everything is derived from observed raw events and clicks: no estimation, no extrapolation.
A rollup recomputes a trailing window (default last 3 UTC days, or since the site's watermark
after an outage), so it is idempotent and safe to retry.
"""

import json
import logging
from collections import defaultdict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.tenancy import tenant_transaction

logger = logging.getLogger("aura.analytics")

EVENTS_ENTITLEMENT = "analytics.events.monthly"
WINDOW_DAYS = 2  # recompute today and the two previous UTC days on every run
TOP_N = 10
RAW_CLICK_RETENTION_DAYS = 90
PURGE_BATCH = 50_000
METER_LAG = timedelta(minutes=2)
DIMENSIONS = {
    "top_pages": "path",
    "top_referrers": "referrer_host",
    "utm_sources": "utm_source",
    "utm_campaigns": "utm_campaign",
}


@dataclass
class DayStats:
    pageviews: int = 0
    visitors: int = 0
    events: int = 0
    top: dict[str, list[dict[str, Any]]] = field(
        default_factory=lambda: {name: [] for name in DIMENSIONS}
    )


def day_start(day: date) -> datetime:
    return datetime.combine(day, time.min, tzinfo=UTC)


async def aggregate_site_days(
    session: AsyncSession, tenant_id: UUID, site_id: UUID, start: date, end: date
) -> dict[date, DayStats]:
    """Aggregate raw events for ``start..end`` (inclusive). Caller owns the tenant transaction."""
    params = {
        "t": tenant_id,
        "s": site_id,
        "lo": day_start(start),
        "hi": day_start(end + timedelta(days=1)),
    }
    days: dict[date, DayStats] = defaultdict(DayStats)
    totals = await session.execute(
        text(
            "SELECT (occurred_at AT TIME ZONE 'UTC')::date AS day, "
            "count(*) FILTER (WHERE event_type = 'pageview') AS pageviews, "
            "count(*) FILTER (WHERE event_type = 'event') AS events, "
            "count(DISTINCT visitor_hash) AS visitors FROM analytics_events "
            "WHERE tenant_id = :t AND site_id = :s AND occurred_at >= :lo AND occurred_at < :hi "
            "GROUP BY 1"
        ),
        params,
    )
    for row in totals:
        days[row.day] = DayStats(row.pageviews, row.visitors, row.events)
    for name, column in DIMENSIONS.items():
        rows = await session.execute(
            text(  # noqa: S608 - column comes from the DIMENSIONS constant, values are bound
                f"SELECT day, key, n FROM (SELECT day, key, n, row_number() OVER "
                f"(PARTITION BY day ORDER BY n DESC, key) AS rn FROM ("
                f"SELECT (occurred_at AT TIME ZONE 'UTC')::date AS day, {column} AS key, "
                f"count(*) AS n FROM analytics_events WHERE tenant_id = :t AND site_id = :s "
                f"AND occurred_at >= :lo AND occurred_at < :hi AND event_type = 'pageview' "
                f"AND {column} IS NOT NULL GROUP BY 1, 2) g) r WHERE rn <= {TOP_N} "
                f"ORDER BY day, n DESC, key"
            ),
            params,
        )
        for row in rows:
            days[row.day].top[name].append({"key": row.key, "count": row.n})
    return dict(days)


async def _attribution_rows(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, start: date, end: date
) -> list[dict[str, Any]]:
    params = {
        "t": tenant_id,
        "w": workspace_id,
        "lo": day_start(start),
        "hi": day_start(end + timedelta(days=1)),
    }
    merged: dict[tuple[Any, ...], dict[str, Any]] = {}

    def add(
        day: date,
        kind: str,
        key: str,
        link_id: UUID | None,
        product: UUID | None,
        clicks: int,
        visits: int,
    ) -> None:
        slot = merged.setdefault(
            (day, kind, key, product),
            {
                "day": day,
                "kind": kind,
                "key": key,
                "link_id": link_id,
                "product_id": product,
                "clicks": 0,
                "visits": 0,
            },
        )
        slot["clicks"] += clicks
        slot["visits"] += visits

    visits = await session.execute(
        text(
            "SELECT (e.occurred_at AT TIME ZONE 'UTC')::date AS day, 'campaign' AS kind, "
            "lower(e.utm_campaign) AS key, NULL::uuid AS link_id, s.product_id, count(*) AS n "
            "FROM analytics_events e JOIN analytics_sites s "
            "ON s.id = e.site_id AND s.tenant_id = e.tenant_id "
            "WHERE e.tenant_id = :t AND e.workspace_id = :w AND e.event_type = 'pageview' "
            "AND e.occurred_at >= :lo AND e.occurred_at < :hi AND e.utm_campaign IS NOT NULL "
            "GROUP BY 1, 3, 5 "
            "UNION ALL "
            "SELECT (e.occurred_at AT TIME ZONE 'UTC')::date, 'source', lower(e.utm_source), "
            "NULL::uuid, s.product_id, count(*) FROM analytics_events e JOIN analytics_sites s "
            "ON s.id = e.site_id AND s.tenant_id = e.tenant_id "
            "WHERE e.tenant_id = :t AND e.workspace_id = :w AND e.event_type = 'pageview' "
            "AND e.occurred_at >= :lo AND e.occurred_at < :hi AND e.utm_source IS NOT NULL "
            "GROUP BY 1, 3, 5 "
            "UNION ALL "
            "SELECT (e.occurred_at AT TIME ZONE 'UTC')::date, 'link', l.slug, l.id, l.product_id, "
            "count(*) FROM analytics_events e JOIN tracked_links l "
            "ON l.slug = e.utm_id AND l.tenant_id = e.tenant_id "
            "WHERE e.tenant_id = :t AND e.workspace_id = :w AND e.event_type = 'pageview' "
            "AND e.occurred_at >= :lo AND e.occurred_at < :hi GROUP BY 1, 3, 4, 5"
        ),
        params,
    )
    for row in visits:
        add(row.day, row.kind, row.key, row.link_id, row.product_id, 0, row.n)
    clicks = await session.execute(
        text(
            "SELECT (c.clicked_at AT TIME ZONE 'UTC')::date AS day, l.id AS link_id, l.slug, "
            "lower(l.utm_campaign) AS campaign, lower(l.utm_source) AS source, l.product_id, "
            "count(*) AS n FROM tracked_link_clicks c JOIN tracked_links l "
            "ON l.id = c.link_id AND l.tenant_id = c.tenant_id "
            "WHERE c.tenant_id = :t AND c.workspace_id = :w AND c.clicked_at >= :lo "
            "AND c.clicked_at < :hi GROUP BY 1, 2, 3, 4, 5, 6"
        ),
        params,
    )
    for row in clicks:
        add(row.day, "link", row.slug, row.link_id, row.product_id, row.n, 0)
        if row.campaign:
            add(row.day, "campaign", row.campaign, None, row.product_id, row.n, 0)
        if row.source:
            add(row.day, "source", row.source, None, row.product_id, row.n, 0)
    return list(merged.values())


DroppedLookup = Callable[[UUID, date], Awaitable[int]]


@dataclass(frozen=True)
class RollupSummary:
    sites: int
    days_written: int
    attribution_rows: int
    metered_events: int
    purged_events: int


async def rollup_workspace(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    now: datetime | None = None,
    dropped_lookup: DroppedLookup | None = None,
) -> RollupSummary:
    """Roll up, meter and purge every site of one workspace in a single tenant transaction."""
    now = now or datetime.now(UTC)
    today = now.date()
    meter_to = now - METER_LAG
    default_start = today - timedelta(days=WINDOW_DAYS)
    window_start = default_start
    days_written = metered_total = purged_total = 0
    async with tenant_transaction(session, tenant_id, workspace_id):
        sites = (
            await session.execute(
                text(
                    "SELECT id, retention_days, rolled_up_through, metered_through "
                    "FROM analytics_sites WHERE tenant_id = :t AND workspace_id = :w "
                    "ORDER BY id FOR UPDATE"
                ),
                {"t": tenant_id, "w": workspace_id},
            )
        ).all()
        for site in sites:
            if site.rolled_up_through is not None:
                start = min(default_start, site.rolled_up_through.astimezone(UTC).date())
            else:
                earliest = (
                    await session.execute(
                        text(
                            "SELECT min(occurred_at) FROM analytics_events "
                            "WHERE tenant_id = :t AND site_id = :s"
                        ),
                        {"t": tenant_id, "s": site.id},
                    )
                ).scalar_one()
                start = (
                    min(default_start, earliest.astimezone(UTC).date())
                    if earliest
                    else (default_start)
                )
            # Never recompute days whose raw events may already be partly purged.
            # A site that was never rolled up has had nothing purged (purging follows rollup),
            # so its oldest raw events must be aggregated before retention deletes them.
            if site.rolled_up_through is not None:
                start = max(
                    start, (now - timedelta(days=site.retention_days)).date() + timedelta(days=1)
                )
            start = min(start, today)
            window_start = min(window_start, start)
            stats = await aggregate_site_days(session, tenant_id, site.id, start, today)
            existing = {
                row.day: row.dropped_events
                for row in await session.execute(
                    text(
                        "SELECT day, dropped_events FROM analytics_daily "
                        "WHERE tenant_id = :t AND site_id = :s AND day >= :d"
                    ),
                    {"t": tenant_id, "s": site.id, "d": start},
                )
            }
            dropped: dict[date, int] = {}
            for offset in range((today - start).days + 1):
                day = start + timedelta(days=offset)
                observed = await dropped_lookup(site.id, day) if dropped_lookup else 0
                dropped[day] = max(existing.get(day, 0), observed)
            await session.execute(
                text(
                    "DELETE FROM analytics_daily WHERE tenant_id = :t AND site_id = :s "
                    "AND day >= :d"
                ),
                {"t": tenant_id, "s": site.id, "d": start},
            )
            rows = []
            for day in sorted(set(stats) | {d for d, n in dropped.items() if n}):
                value = stats.get(day, DayStats())
                rows.append(
                    {
                        "t": tenant_id,
                        "w": workspace_id,
                        "s": site.id,
                        "day": day,
                        "pv": value.pageviews,
                        "vi": value.visitors,
                        "ev": value.events,
                        "dr": dropped.get(day, 0),
                        "tp": _json(value.top["top_pages"]),
                        "tr": _json(value.top["top_referrers"]),
                        "us": _json(value.top["utm_sources"]),
                        "uc": _json(value.top["utm_campaigns"]),
                    }
                )
            if rows:
                await session.execute(
                    text(
                        "INSERT INTO analytics_daily (tenant_id, workspace_id, site_id, day, "
                        "pageviews, visitors, events, dropped_events, top_pages, top_referrers, "
                        "utm_sources, utm_campaigns) VALUES (:t, :w, :s, :day, :pv, :vi, :ev, "
                        ":dr, CAST(:tp AS jsonb), CAST(:tr AS jsonb), CAST(:us AS jsonb), "
                        "CAST(:uc AS jsonb))"
                    ),
                    rows,
                )
            days_written += len(rows)

            metered = (
                await session.execute(
                    text(
                        "SELECT count(*) FROM analytics_events WHERE tenant_id = :t "
                        "AND site_id = :s AND occurred_at <= :until "
                        "AND (CAST(:since AS timestamptz) IS NULL OR occurred_at > :since)"
                    ),
                    {
                        "t": tenant_id,
                        "s": site.id,
                        "until": meter_to,
                        "since": site.metered_through,
                    },
                )
            ).scalar_one()
            if metered:
                await session.execute(
                    text(
                        "INSERT INTO usage_events (id, tenant_id, workspace_id, entitlement_key, "
                        "quantity, idempotency_key, occurred_at) VALUES (gen_random_uuid(), :t, "
                        ":w, :key, :q, :ik, now()) ON CONFLICT DO NOTHING"
                    ),
                    {
                        "t": tenant_id,
                        "w": workspace_id,
                        "key": EVENTS_ENTITLEMENT,
                        "q": metered,
                        "ik": f"analytics:{site.id}:{meter_to.isoformat()}",
                    },
                )
            metered_total += metered
            purge_before = now - timedelta(days=site.retention_days)
            purged = await session.execute(
                text(
                    "DELETE FROM analytics_events WHERE ctid IN (SELECT ctid FROM "
                    "analytics_events WHERE tenant_id = :t AND site_id = :s "
                    "AND occurred_at < :before LIMIT :batch)"
                ),
                {"t": tenant_id, "s": site.id, "before": purge_before, "batch": PURGE_BATCH},
            )
            purged_total += purged.rowcount or 0
            await session.execute(
                text(
                    "UPDATE analytics_sites SET rolled_up_through = :now, "
                    "metered_through = :to WHERE id = :s AND tenant_id = :t"
                ),
                {"now": now, "to": meter_to, "s": site.id, "t": tenant_id},
            )

        attribution = await _attribution_rows(session, tenant_id, workspace_id, window_start, today)
        await session.execute(
            text(
                "DELETE FROM analytics_attribution_daily WHERE tenant_id = :t "
                "AND workspace_id = :w AND day >= :d"
            ),
            {"t": tenant_id, "w": workspace_id, "d": window_start},
        )
        if attribution:
            await session.execute(
                text(
                    "INSERT INTO analytics_attribution_daily (tenant_id, workspace_id, day, kind, "
                    "key, link_id, product_id, clicks, visits) VALUES (:t, :w, :day, :kind, "
                    ":key, :link_id, :product_id, :clicks, :visits)"
                ),
                [{"t": tenant_id, "w": workspace_id, **row} for row in attribution],
            )
        await session.execute(
            text(
                "DELETE FROM tracked_link_clicks WHERE ctid IN (SELECT ctid FROM "
                "tracked_link_clicks WHERE tenant_id = :t AND workspace_id = :w "
                "AND clicked_at < :before LIMIT :batch)"
            ),
            {
                "t": tenant_id,
                "w": workspace_id,
                "before": min(
                    now - timedelta(days=RAW_CLICK_RETENTION_DAYS), day_start(window_start)
                ),
                "batch": PURGE_BATCH,
            },
        )
    return RollupSummary(len(sites), days_written, len(attribution), metered_total, purged_total)


def _json(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"))
