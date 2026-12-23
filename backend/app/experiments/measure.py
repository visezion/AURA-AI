# ruff: noqa: S608 - SQL fragments are constant column lists or allow-listed identifiers
"""Reads the recorded events that experiments are measured on (raw SQL under tenant RLS).

Callers must already be inside ``tenant_transaction``. Nothing here writes or estimates data: a
variant whose artifact is gone or not measurable is reported as unavailable, never as zero.
"""

from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.experiments.rules import LINK_ARTIFACTS, METRICS, Arm

LINK_COLUMN = {"tracked_link": "id", "publication": "publication_id", "content_asset": "content_id"}
ARTIFACT_TABLE = {
    "tracked_link": "tracked_links",
    "publication": "publications",
    "content_asset": "content_assets",
    "email_campaign": "email_campaigns",
}


async def artifact_exists(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, kind: str, artifact_id: UUID
) -> bool:
    table = ARTIFACT_TABLE[kind]
    found = (
        await session.execute(
            text(  # noqa: S608 - table name comes from the constant mapping above
                f"SELECT 1 FROM {table} WHERE id = :a AND tenant_id = :t AND workspace_id = :w"
            ),
            {"a": artifact_id, "t": tenant_id, "w": workspace_id},
        )
    ).first()
    return found is not None


async def artifact_labels(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, variants: list[Any]
) -> dict[UUID, str | None]:
    """Best-effort display label per artifact id (None when the artifact no longer exists)."""
    queries = {
        "tracked_link": "SELECT id, coalesce(label, '/l/' || slug) AS label FROM tracked_links",
        "content_asset": "SELECT id, coalesce(title, 'Content asset') AS label FROM content_assets",
        "email_campaign": "SELECT id, name AS label FROM email_campaigns",
        "publication": "SELECT id, 'Publication ' || left(id::text, 8) AS label FROM publications",
    }
    labels: dict[UUID, str | None] = {}
    for kind, sql in queries.items():
        ids = [v.artifact_id for v in variants if v.artifact_kind == kind]
        if not ids:
            continue
        rows = await session.execute(
            text(  # noqa: S608 - fixed SQL fragments above; values are bound parameters
                f"{sql} WHERE id = ANY(:ids) AND tenant_id = :t AND workspace_id = :w"
            ),
            {"ids": ids, "t": tenant_id, "w": workspace_id},
        )
        labels.update({row.id: row.label for row in rows})
    for variant in variants:
        labels.setdefault(variant.artifact_id, None)
    return labels


async def _links(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, variant: Any
) -> list[Any]:
    column = LINK_COLUMN[variant.artifact_kind]
    rows = await session.execute(
        text(  # noqa: S608 - column name comes from the constant mapping above
            f"SELECT id, slug FROM tracked_links WHERE {column} = :a AND tenant_id = :t "
            "AND workspace_id = :w"
        ),
        {"a": variant.artifact_id, "t": tenant_id, "w": workspace_id},
    )
    return list(rows)


async def _email_tracking(session: AsyncSession, tenant_id: UUID, workspace_id: UUID) -> bool:
    value = (
        await session.execute(
            text(
                "SELECT tracking_enabled FROM email_settings "
                "WHERE tenant_id = :t AND workspace_id = :w"
            ),
            {"t": tenant_id, "w": workspace_id},
        )
    ).scalar_one_or_none()
    return bool(value)


async def load_arms(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    metric_key: str,
    goal_name: str | None,
    variants: list[Any],
    window_start: datetime,
    window_end: datetime,
) -> list[Arm]:
    metric = METRICS[metric_key]
    params: dict[str, Any] = {"t": tenant_id, "w": workspace_id, "s": window_start, "e": window_end}
    arms: list[Arm] = []
    tracking = (
        await _email_tracking(session, tenant_id, workspace_id)
        if metric_key in ("email_click_rate", "email_open_rate")
        else True
    )
    for variant in variants:
        arm = Arm(
            variant.id, variant.name, variant.is_control, 0, None if metric.kind == "count" else 0
        )
        arms.append(arm)
        if window_end <= window_start:
            continue
        if variant.artifact_kind in LINK_ARTIFACTS:
            links = await _links(session, tenant_id, workspace_id, variant)
            if not links:
                arm.available, arm.note = False, "no_tracked_links"
                continue
            if metric_key == "link_clicks":
                arm.count = (
                    await session.execute(
                        text(
                            "SELECT count(*) FROM tracked_link_clicks WHERE tenant_id = :t "
                            "AND workspace_id = :w AND link_id = ANY(:ids) "
                            "AND clicked_at >= :s AND clicked_at < :e"
                        ),
                        {**params, "ids": [link.id for link in links]},
                    )
                ).scalar_one()
            else:
                row = (
                    await session.execute(
                        text(
                            "WITH landing AS (SELECT site_id, visitor_hash, "
                            "(occurred_at AT TIME ZONE 'UTC')::date AS d, "
                            "min(occurred_at) AS first_at FROM analytics_events "
                            "WHERE tenant_id = :t AND workspace_id = :w "
                            "AND event_type = 'pageview' AND utm_id = ANY(:slugs) "
                            "AND occurred_at >= :s AND occurred_at < :e "
                            "GROUP BY site_id, visitor_hash, d) "
                            "SELECT count(*) AS trials, count(*) FILTER (WHERE EXISTS ("
                            "SELECT 1 FROM analytics_events g WHERE g.tenant_id = :t "
                            "AND g.site_id = l.site_id AND g.visitor_hash = l.visitor_hash "
                            "AND g.event_type = 'event' AND g.name = :goal "
                            "AND g.occurred_at >= l.first_at AND g.occurred_at < :e "
                            "AND (g.occurred_at AT TIME ZONE 'UTC')::date = l.d)) AS successes "
                            "FROM landing l"
                        ),
                        {**params, "slugs": [link.slug for link in links], "goal": goal_name},
                    )
                ).one()
                arm.trials, arm.count = int(row.trials), int(row.successes)
        else:
            if not await artifact_exists(
                session, tenant_id, workspace_id, "email_campaign", variant.artifact_id
            ):
                arm.available, arm.note = False, "artifact_missing"
                continue
            if not tracking:
                arm.available, arm.note = False, "email_tracking_disabled"
                continue
            event_type = "click" if metric_key == "email_click_rate" else "open"
            row = (
                await session.execute(
                    text(
                        "SELECT count(*) AS trials, count(*) FILTER (WHERE EXISTS ("
                        "SELECT 1 FROM email_events ev WHERE ev.tenant_id = m.tenant_id "
                        "AND ev.message_id = m.id AND ev.type = :etype "
                        "AND ev.occurred_at < :e)) AS successes FROM email_messages m "
                        "WHERE m.tenant_id = :t AND m.workspace_id = :w AND m.campaign_id = :c "
                        "AND m.status = 'sent' AND m.sent_at >= :s AND m.sent_at < :e"
                    ),
                    {**params, "c": variant.artifact_id, "etype": event_type},
                )
            ).one()
            arm.trials, arm.count = int(row.trials), int(row.successes)
    return arms
