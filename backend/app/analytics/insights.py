"""Deterministic, explainable analytics recommendations (Analytics Agent v0).

Every statement cites the observed numbers it was derived from and the minimum sample it
needed. Below the threshold the result is an explicit ``insufficient_data`` item: nothing is
estimated, smoothed or extrapolated.

Data sources, all first-party and observed:
* ``metric_observations`` (latest observation per publication, provider API values only),
  joined through ``publications`` and ``channel_connections`` to a channel (provider);
* tracked-link clicks, attributed to a channel through the link's ``publication_id``;
* site visits attributed by ``utm_source`` (convention: lowercase provider name, e.g.
  ``mastodon``) and ``utm_campaign``.

Publications are not product-scoped, so ``product_id`` filters tracked links and site visits
while engagement stays workspace-wide (reported in ``notes``).
"""

from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.tenancy import tenant_transaction

MIN_PUBLICATIONS = 3
MIN_CLICKS = 20
MIN_VISITS = 30
ENGAGEMENT_KEYS = ("likes", "reposts", "replies", "quotes")


@dataclass
class ChannelStat:
    channel: str
    published_publications: int = 0
    observed_publications: int = 0
    engagement_total: int = 0
    engagement_per_post: float | None = None
    link_clicks: int = 0
    site_visits: int = 0
    sufficient_engagement: bool = False


@dataclass
class CampaignStat:
    campaign: str
    link_clicks: int = 0
    site_visits: int = 0


@dataclass
class Insight:
    id: str
    kind: str
    status: str  # ok | insufficient_data
    statement: str
    numbers: dict[str, Any] = field(default_factory=dict)
    required: dict[str, int] = field(default_factory=dict)


def engagement_of(metrics: dict[str, Any]) -> int | None:
    """Sum of the engagement counters the provider actually returned (never fills gaps)."""
    values = [
        int(metrics[key])
        for key in ENGAGEMENT_KEYS
        if isinstance(metrics.get(key), int | float) and not isinstance(metrics.get(key), bool)
    ]
    return sum(values) if values else None


async def _load(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID | None,
    since: datetime,
) -> tuple[list[ChannelStat], list[CampaignStat]]:
    params = {
        "t": tenant_id,
        "w": workspace_id,
        "since": since,
        "day": since.date(),
        "p": product_id,
    }
    channels: dict[str, ChannelStat] = {}

    def channel(name: str) -> ChannelStat:
        return channels.setdefault(name, ChannelStat(name))

    publications = await session.execute(
        text(
            "SELECT cc.provider, p.id, o.metrics FROM publications p "
            "JOIN channel_connections cc ON cc.tenant_id = p.tenant_id "
            "AND cc.id = p.channel_connection_id "
            "LEFT JOIN LATERAL (SELECT metrics FROM metric_observations m "
            "WHERE m.tenant_id = p.tenant_id AND m.publication_id = p.id "
            "ORDER BY m.collected_at DESC LIMIT 1) o ON true "
            "WHERE p.tenant_id = :t AND p.workspace_id = :w AND p.status = 'published' "
            "AND p.published_at >= :since LIMIT 5000"
        ),
        params,
    )
    for row in publications:
        stat = channel(row.provider)
        stat.published_publications += 1
        engagement = engagement_of(row.metrics) if row.metrics else None
        if engagement is not None:
            stat.observed_publications += 1
            stat.engagement_total += engagement
    clicks = await session.execute(
        text(
            "SELECT cc.provider, COALESCE(sum(a.clicks), 0) AS clicks "
            "FROM analytics_attribution_daily a "
            "JOIN tracked_links l ON l.id = a.link_id AND l.tenant_id = a.tenant_id "
            "JOIN publications p ON p.id = l.publication_id AND p.tenant_id = l.tenant_id "
            "JOIN channel_connections cc ON cc.tenant_id = p.tenant_id "
            "AND cc.id = p.channel_connection_id "
            "WHERE a.tenant_id = :t AND a.workspace_id = :w AND a.kind = 'link' "
            "AND a.day >= :day AND (CAST(:p AS uuid) IS NULL OR l.product_id = :p) "
            "GROUP BY cc.provider"
        ),
        params,
    )
    for row in clicks:
        channel(row.provider).link_clicks += int(row.clicks)
    sources = await session.execute(
        text(
            "SELECT key, COALESCE(sum(visits), 0) AS visits FROM analytics_attribution_daily "
            "WHERE tenant_id = :t AND workspace_id = :w AND kind = 'source' AND day >= :day "
            "AND (CAST(:p AS uuid) IS NULL OR product_id = :p) GROUP BY key"
        ),
        params,
    )
    for row in sources:
        channel(row.key).site_visits += int(row.visits)
    campaigns: dict[str, CampaignStat] = {}
    rows = await session.execute(
        text(
            "SELECT key, COALESCE(sum(clicks), 0) AS clicks, COALESCE(sum(visits), 0) AS visits "
            "FROM analytics_attribution_daily WHERE tenant_id = :t AND workspace_id = :w "
            "AND kind = 'campaign' AND day >= :day "
            "AND (CAST(:p AS uuid) IS NULL OR product_id = :p) GROUP BY key"
        ),
        params,
    )
    for row in rows:
        campaigns[row.key] = CampaignStat(row.key, int(row.clicks), int(row.visits))
    for stat in channels.values():
        if stat.observed_publications:
            stat.engagement_per_post = round(stat.engagement_total / stat.observed_publications, 2)
        stat.sufficient_engagement = stat.observed_publications >= MIN_PUBLICATIONS
    ordered = sorted(channels.values(), key=lambda c: c.channel)
    return ordered, sorted(campaigns.values(), key=lambda c: c.campaign)


async def channel_performance(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID | None,
    since: datetime,
) -> list[ChannelStat]:
    """Observed per-channel performance since ``since``; opens its own tenant transaction."""
    async with tenant_transaction(session, tenant_id, workspace_id):
        channels, _ = await _load(session, tenant_id, workspace_id, product_id, since)
    return channels


def _ratio(top: float, other: float) -> str:
    return f" ({top / other:.2f}x)" if other > 0 else ""


def build_insights(channels: list[ChannelStat], campaigns: list[CampaignStat]) -> list[Insight]:
    insights: list[Insight] = []

    eligible = sorted(
        (c for c in channels if c.sufficient_engagement and c.engagement_per_post is not None),
        key=lambda c: (-(c.engagement_per_post or 0), c.channel),
    )
    if len(eligible) >= 2:
        top, runner = eligible[0], eligible[1]
        insights.append(
            Insight(
                "engagement_by_channel",
                "channel_engagement",
                "ok",
                f"{top.channel} posts averaged {top.engagement_per_post} engagements per post "
                f"({top.observed_publications} posts with metrics) versus "
                f"{runner.engagement_per_post} on {runner.channel} "
                f"({runner.observed_publications} posts)"
                f"{_ratio(top.engagement_per_post or 0, runner.engagement_per_post or 0)}.",
                {
                    c.channel: {
                        "engagement_per_post": c.engagement_per_post,
                        "posts_with_metrics": c.observed_publications,
                        "engagement_total": c.engagement_total,
                    }
                    for c in eligible
                },
                {"posts_with_metrics_per_channel": MIN_PUBLICATIONS, "channels": 2},
            )
        )
    else:
        insights.append(
            Insight(
                "engagement_by_channel",
                "channel_engagement",
                "insufficient_data",
                f"Insufficient data to compare channels by engagement: at least "
                f"{MIN_PUBLICATIONS} published posts with collected metrics are needed on two or "
                "more channels.",
                {c.channel: {"posts_with_metrics": c.observed_publications} for c in channels},
                {"posts_with_metrics_per_channel": MIN_PUBLICATIONS, "channels": 2},
            )
        )

    insights.append(
        _share_insight(
            "clicks_by_channel",
            "channel_clicks",
            channels,
            lambda c: c.link_clicks,
            MIN_CLICKS,
            "tracked-link clicks",
        )
    )
    insights.append(
        _share_insight(
            "visits_by_source",
            "channel_visits",
            channels,
            lambda c: c.site_visits,
            MIN_VISITS,
            "site visits attributed by utm_source",
        )
    )

    total_visits = sum(c.site_visits for c in campaigns)
    if len(campaigns) >= 2 and total_visits >= MIN_VISITS:
        best = max(campaigns, key=lambda c: (c.site_visits, c.campaign))
        share = round(100 * best.site_visits / total_visits, 1)
        insights.append(
            Insight(
                "top_campaign",
                "campaign_visits",
                "ok",
                f"Campaign '{best.campaign}' brought {best.site_visits} of {total_visits} "
                f"campaign-attributed visits ({share}%) and {best.link_clicks} tracked clicks.",
                {c.campaign: {"visits": c.site_visits, "clicks": c.link_clicks} for c in campaigns},
                {"campaign_visits": MIN_VISITS, "campaigns": 2},
            )
        )
    else:
        insights.append(
            Insight(
                "top_campaign",
                "campaign_visits",
                "insufficient_data",
                f"Insufficient data to compare campaigns: at least {MIN_VISITS} attributed visits "
                "across two or more utm_campaign values are needed.",
                {"campaigns": len(campaigns), "campaign_visits": total_visits},
                {"campaign_visits": MIN_VISITS, "campaigns": 2},
            )
        )
    return insights


def _share_insight(
    insight_id: str,
    kind: str,
    channels: list[ChannelStat],
    value: Any,
    minimum: int,
    label: str,
) -> Insight:
    counted = [(c.channel, value(c)) for c in channels if value(c) > 0]
    total = sum(count for _, count in counted)
    if len(counted) >= 2 and total >= minimum:
        counted.sort(key=lambda item: (-item[1], item[0]))
        name, count = counted[0]
        share = round(100 * count / total, 1)
        return Insight(
            insight_id,
            kind,
            "ok",
            f"{name} accounts for {count} of {total} {label} ({share}%).",
            dict(counted),
            {"total": minimum, "channels": 2},
        )
    return Insight(
        insight_id,
        kind,
        "insufficient_data",
        f"Insufficient data to compare channels by {label}: at least {minimum} observations "
        "across two or more channels are needed.",
        {"total": total, "channels": len(counted)},
        {"total": minimum, "channels": 2},
    )


async def insight_report(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID | None,
    since: datetime,
) -> dict[str, Any]:
    async with tenant_transaction(session, tenant_id, workspace_id):
        channels, campaigns = await _load(session, tenant_id, workspace_id, product_id, since)
    notes = [
        "Only observed data is used; thresholds are minimum samples, not estimates.",
        "Site visits and clicks are refreshed hourly by the analytics rollup.",
    ]
    if product_id is not None:
        notes.append(
            "Engagement is workspace-wide: publications are not product-scoped. "
            "Clicks and visits are filtered to the product."
        )
    return {
        "since": since,
        "product_id": product_id,
        "generated_at": datetime.now(UTC),
        "channels": [asdict(c) for c in channels],
        "campaigns": [asdict(c) for c in campaigns],
        "insights": [asdict(i) for i in build_insights(channels, campaigns)],
        "notes": notes,
    }
