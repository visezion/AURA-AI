"""Authenticated analytics management: sites, tracked links, summaries and link statistics.

Every operation authorizes through workspace membership (default deny), runs inside a tenant
transaction (forced RLS) and audits mutations in the same transaction. Mutations carry an
Idempotency-Key: creates are unique per (tenant, key), updates/deletes remember the last key.
"""

import json
import secrets
from collections import defaultdict
from datetime import UTC, date, datetime, timedelta
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.analytics import privacy
from app.analytics.rollup import (
    RAW_CLICK_RETENTION_DAYS,
    aggregate_site_days,
    day_start,
)
from app.analytics.script import snippet
from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.entitlements import IdempotencyConflictError
from app.core.pagination import Page, decode_time_id, make_page
from app.core.tenancy import tenant_transaction

MAX_RANGE_DAYS = 366
SITE_COLUMNS = (
    "id, tenant_id, workspace_id, product_id, name, site_key, domains, props_allowlist, status, "
    "retention_days, rolled_up_through, version, created_at, updated_at, last_mutation_key, "
    "idempotency_key"
)
LINK_COLUMNS = (
    "id, tenant_id, workspace_id, product_id, campaign_id, publication_id, content_id, slug, "
    "label, destination_url, utm_source, utm_medium, utm_campaign, utm_content, utm_term, status, "
    "version, created_at, updated_at, last_mutation_key, idempotency_key"
)
SITE_UPDATABLE = {"name", "domains", "props_allowlist", "status", "retention_days", "product_id"}
LINK_UPDATABLE = {
    "label",
    "destination_url",
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_content",
    "utm_term",
    "status",
    "product_id",
    "campaign_id",
    "publication_id",
    "content_id",
}
JSON_COLUMNS = {"domains", "props_allowlist"}


class AnalyticsError(Exception):
    def __init__(self, code: str, status_code: int = 404) -> None:
        self.code = code
        self.status_code = status_code
        super().__init__(code)


def validate_destination(value: str) -> str:
    """http(s) only; no credentials in the URL; no control characters or whitespace."""
    candidate = value.strip()
    if (
        not candidate
        or len(candidate) > 2000
        or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in candidate)
    ):
        raise ValueError("destination_url is invalid")
    try:
        parts = urlsplit(candidate)
        host = parts.hostname
    except ValueError as exc:
        raise ValueError("destination_url is invalid") from exc
    if parts.scheme.lower() not in ("http", "https") or not host:
        raise ValueError("destination_url must be an http(s) URL")
    if parts.username or parts.password:
        raise ValueError("destination_url must not contain credentials")
    return candidate


async def _authorize(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    permission: Permission,
):
    return await authorize_membership(session, identity, tenant_id, workspace_id, permission)


async def _require_product(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, product_id: UUID | None
) -> None:
    if product_id is None:
        return
    found = (
        await session.execute(
            text("SELECT 1 FROM products WHERE id = :p AND tenant_id = :t AND workspace_id = :w"),
            {"p": product_id, "t": tenant_id, "w": workspace_id},
        )
    ).first()
    if found is None:
        raise AnalyticsError("product_not_found", 404)


def _site_dict(row: Any, base_url: str) -> dict[str, Any]:
    return {
        "id": row.id,
        "tenant_id": row.tenant_id,
        "workspace_id": row.workspace_id,
        "product_id": row.product_id,
        "name": row.name,
        "site_key": row.site_key,
        "domains": list(row.domains),
        "props_allowlist": list(row.props_allowlist),
        "status": row.status,
        "retention_days": row.retention_days,
        "data_through": row.rolled_up_through,
        "version": row.version,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
        "snippet": snippet(base_url, row.site_key),
    }


def _link_dict(row: Any, base_url: str) -> dict[str, Any]:
    data = {
        name: getattr(row, name)
        for name in (
            "id tenant_id workspace_id product_id campaign_id publication_id content_id slug label "
            "destination_url utm_source utm_medium utm_campaign utm_content utm_term status "
            "version created_at updated_at"
        ).split()
    }
    data["short_url"] = f"{base_url.rstrip('/')}/l/{row.slug}"
    return data


# --- sites ------------------------------------------------------------------------------------


async def create_site(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    name: str,
    product_id: UUID | None,
    domains: list[str],
    props_allowlist: list[str],
    retention_days: int,
    idempotency_key: str,
    base_url: str,
) -> tuple[dict[str, Any], bool]:
    context = await _authorize(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    domains = privacy.normalize_domains(domains)
    async with tenant_transaction(session, tenant_id, workspace_id):
        existing = (
            await session.execute(
                text(
                    f"SELECT {SITE_COLUMNS} FROM analytics_sites "
                    "WHERE tenant_id = :t AND idempotency_key = :k"
                ),
                {"t": tenant_id, "k": idempotency_key},
            )
        ).first()
        if existing is not None:
            if (
                existing.workspace_id != workspace_id
                or existing.name != name
                or list(existing.domains) != domains
                or existing.product_id != product_id
            ):
                raise IdempotencyConflictError
            return _site_dict(existing, base_url), True
        await _require_product(session, tenant_id, workspace_id, product_id)
        for _ in range(5):
            try:
                async with session.begin_nested():
                    row = (
                        await session.execute(
                            text(
                                "INSERT INTO analytics_sites (id, tenant_id, workspace_id, "
                                "product_id, name, site_key, domains, props_allowlist, "
                                "retention_days, idempotency_key, created_by) VALUES "
                                "(gen_random_uuid(), :t, :w, :p, :name, :key, "
                                "CAST(:domains AS jsonb), CAST(:props AS jsonb), :days, :ik, :u) "
                                f"RETURNING {SITE_COLUMNS}"
                            ),
                            {
                                "t": tenant_id,
                                "w": workspace_id,
                                "p": product_id,
                                "name": name,
                                "key": "ak_" + secrets.token_urlsafe(18),
                                "domains": json.dumps(domains),
                                "props": json.dumps(props_allowlist),
                                "days": retention_days,
                                "ik": idempotency_key,
                                "u": context.user_id,
                            },
                        )
                    ).one()
                break
            except IntegrityError as exc:
                if "site_key" not in str(exc.orig):
                    raise IdempotencyConflictError from exc
        else:  # pragma: no cover - 5 collisions of a 144-bit key
            raise AnalyticsError("site_key_unavailable", 503)
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=context.user_id,
            action="analytics.site.create",
            resource_type="analytics_site",
            resource_id=row.id,
            idempotency_key=idempotency_key,
        )
        return _site_dict(row, base_url), False


async def list_sites(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    base_url: str,
    limit: int = 200,
    cursor: str | None = None,
) -> Page:
    await _authorize(session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ)
    after = decode_time_id(cursor)
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    f"SELECT {SITE_COLUMNS} FROM analytics_sites WHERE tenant_id = :t "
                    "AND workspace_id = :w AND (CAST(:ca AS timestamptz) IS NULL "
                    "OR (created_at, id) < (CAST(:ca AS timestamptz), CAST(:ci AS uuid))) "
                    "ORDER BY created_at DESC, id DESC LIMIT :n"
                ),
                {
                    "t": tenant_id,
                    "w": workspace_id,
                    "ca": after[0] if after else None,
                    "ci": after[1] if after else None,
                    "n": limit + 1,
                },
            )
        ).all()
        return make_page(
            rows, limit, [_site_dict(row, base_url) for row in rows],
            lambda r: (r.created_at, r.id),
        )  # fmt: skip


async def _site_row(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, site_id: UUID, *, lock: bool = False
) -> Any:
    row = (
        await session.execute(
            text(
                f"SELECT {SITE_COLUMNS} FROM analytics_sites WHERE id = :id AND tenant_id = :t "
                f"AND workspace_id = :w{' FOR UPDATE' if lock else ''}"
            ),
            {"id": site_id, "t": tenant_id, "w": workspace_id},
        )
    ).first()
    if row is None:
        raise AnalyticsError("site_not_found", 404)
    return row


async def get_site(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    site_id: UUID,
    *,
    base_url: str,
) -> dict[str, Any]:
    await _authorize(session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ)
    async with tenant_transaction(session, tenant_id, workspace_id):
        return _site_dict(await _site_row(session, tenant_id, workspace_id, site_id), base_url)


async def update_site(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    site_id: UUID,
    *,
    version: int,
    changes: dict[str, Any],
    idempotency_key: str,
    base_url: str,
) -> tuple[dict[str, Any], str, bool]:
    """Returns (site, site_key, replay); the key lets the caller invalidate the collector cache."""
    context = await _authorize(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    if "domains" in changes:
        changes["domains"] = privacy.normalize_domains(changes["domains"])
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = await _site_row(session, tenant_id, workspace_id, site_id, lock=True)
        if row.last_mutation_key == idempotency_key:
            return _site_dict(row, base_url), row.site_key, True
        if row.version != version:
            raise AnalyticsError("version_conflict", 409)
        if "product_id" in changes:
            await _require_product(session, tenant_id, workspace_id, changes["product_id"])
        updated = await _apply_update(
            session,
            "analytics_sites",
            SITE_COLUMNS,
            SITE_UPDATABLE,
            row.id,
            tenant_id,
            changes,
            idempotency_key,
        )
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=context.user_id,
            action="analytics.site.update",
            resource_type="analytics_site",
            resource_id=row.id,
            idempotency_key=idempotency_key,
        )
        return _site_dict(updated, base_url), row.site_key, False


async def delete_site(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    site_id: UUID,
    *,
    idempotency_key: str,
) -> str | None:
    """Hard-delete a site and (by cascade) all its events and rollups. Returns its key."""
    context = await _authorize(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        deleted = (
            await session.execute(
                text(
                    "DELETE FROM analytics_sites WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w RETURNING id, site_key"
                ),
                {"id": site_id, "t": tenant_id, "w": workspace_id},
            )
        ).first()
        if deleted is None:
            return None
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=context.user_id,
            action="analytics.site.delete",
            resource_type="analytics_site",
            resource_id=deleted.id,
            idempotency_key=idempotency_key,
        )
        return deleted.site_key


async def _apply_update(
    session: AsyncSession,
    table: str,
    columns: str,
    allowed: set[str],
    row_id: UUID,
    tenant_id: UUID,
    changes: dict[str, Any],
    idempotency_key: str,
) -> Any:
    assignments = ["version = version + 1", "updated_at = now()", "last_mutation_key = :last_key"]
    params: dict[str, Any] = {"id": row_id, "t": tenant_id, "last_key": idempotency_key}
    for column, value in changes.items():
        if column not in allowed:
            continue
        if column in JSON_COLUMNS:
            assignments.append(f"{column} = CAST(:{column} AS jsonb)")
            params[column] = json.dumps(value)
        else:
            assignments.append(f"{column} = :{column}")
            params[column] = value
    return (
        await session.execute(
            text(  # noqa: S608 - column names come from the allow-list above; values are bound
                f"UPDATE {table} SET {', '.join(assignments)} "
                f"WHERE id = :id AND tenant_id = :t RETURNING {columns}"
            ),
            params,
        )
    ).one()


# --- summary ----------------------------------------------------------------------------------


def resolve_range(date_from: date | None, date_to: date | None) -> tuple[date, date]:
    today = datetime.now(UTC).date()
    end = date_to or today
    start = date_from or end - timedelta(days=29)
    if start > end:
        raise AnalyticsError("invalid_range", 422)
    if (end - start).days + 1 > MAX_RANGE_DAYS:
        raise AnalyticsError("range_too_large", 422)
    return start, end


async def site_summary(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    site_id: UUID,
    date_from: date | None,
    date_to: date | None,
) -> dict[str, Any]:
    await _authorize(session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ)
    start, end = resolve_range(date_from, date_to)
    async with tenant_transaction(session, tenant_id, workspace_id):
        site = await _site_row(session, tenant_id, workspace_id, site_id)
        # Days before the rollup watermark come from the rolled-up table; the rest are computed
        # live from raw events so the latest hours are never missing.
        watermark = (
            site.rolled_up_through.astimezone(UTC).date() if site.rolled_up_through else None
        )
        stored_end = (
            min(end, watermark - timedelta(days=1)) if watermark else start - timedelta(days=1)
        )
        per_day: dict[date, dict[str, Any]] = {}
        if stored_end >= start:
            rows = await session.execute(
                text(
                    "SELECT day, pageviews, visitors, events, dropped_events, top_pages, "
                    "top_referrers, utm_sources, utm_campaigns FROM analytics_daily "
                    "WHERE tenant_id = :t AND site_id = :s AND day >= :a AND day <= :b"
                ),
                {"t": tenant_id, "s": site_id, "a": start, "b": stored_end},
            )
            for row in rows:
                per_day[row.day] = {
                    "pageviews": row.pageviews,
                    "visitors": row.visitors,
                    "events": row.events,
                    "dropped": row.dropped_events,
                    "top": {
                        "top_pages": row.top_pages,
                        "top_referrers": row.top_referrers,
                        "utm_sources": row.utm_sources,
                        "utm_campaigns": row.utm_campaigns,
                    },
                }
        live_start = max(start, stored_end + timedelta(days=1))
        if live_start <= end:
            live = await aggregate_site_days(session, tenant_id, site_id, live_start, end)
            dropped_rows = await session.execute(
                text(
                    "SELECT day, dropped_events FROM analytics_daily "
                    "WHERE tenant_id = :t AND site_id = :s AND day >= :a AND day <= :b"
                ),
                {"t": tenant_id, "s": site_id, "a": live_start, "b": end},
            )
            dropped = {row.day: row.dropped_events for row in dropped_rows}
            for day, value in live.items():
                per_day[day] = {
                    "pageviews": value.pageviews,
                    "visitors": value.visitors,
                    "events": value.events,
                    "dropped": dropped.get(day, 0),
                    "top": value.top,
                }
    series = []
    totals = {"pageviews": 0, "visitors": 0, "events": 0, "dropped_events": 0}
    merged: dict[str, dict[str, int]] = {
        name: defaultdict(int)
        for name in ("top_pages", "top_referrers", "utm_sources", "utm_campaigns")
    }
    day = start
    while day <= end:
        value = per_day.get(day)
        series.append(
            {
                "day": day,
                "pageviews": value["pageviews"] if value else 0,
                "visitors": value["visitors"] if value else 0,
                "events": value["events"] if value else 0,
            }
        )
        if value:
            totals["pageviews"] += value["pageviews"]
            totals["visitors"] += value["visitors"]
            totals["events"] += value["events"]
            totals["dropped_events"] += value["dropped"]
            for name, items in value["top"].items():
                for item in items:
                    merged[name][item["key"]] += item["count"]
        day += timedelta(days=1)

    def top(name: str) -> list[dict[str, Any]]:
        ranked = sorted(merged[name].items(), key=lambda kv: (-kv[1], kv[0]))[:10]
        return [{"key": key, "count": count} for key, count in ranked]

    return {
        "site_id": site_id,
        "from": start,
        "to": end,
        "totals": totals,
        "timeseries": series,
        "top_pages": top("top_pages"),
        "referrers": top("top_referrers"),
        "utm_sources": top("utm_sources"),
        "utm_campaigns": top("utm_campaigns"),
        "notes": [
            "visitors is the sum of daily unique visitors: visitor hashes rotate every UTC day.",
            "Top lists merge each day's top 10, so long ranges are lower bounds.",
        ],
    }


# --- tracked links ----------------------------------------------------------------------------


async def create_link(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    fields: dict[str, Any],
    idempotency_key: str,
    base_url: str,
) -> tuple[dict[str, Any], bool]:
    context = await _authorize(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        existing = (
            await session.execute(
                text(
                    f"SELECT {LINK_COLUMNS} FROM tracked_links "
                    "WHERE tenant_id = :t AND idempotency_key = :k"
                ),
                {"t": tenant_id, "k": idempotency_key},
            )
        ).first()
        if existing is not None:
            if existing.workspace_id != workspace_id or any(
                getattr(existing, name) != value for name, value in fields.items()
            ):
                raise IdempotencyConflictError
            return _link_dict(existing, base_url), True
        await _require_product(session, tenant_id, workspace_id, fields.get("product_id"))
        columns = sorted(fields)
        for _ in range(5):
            try:
                async with session.begin_nested():
                    row = (
                        await session.execute(
                            text(  # noqa: S608 - column names are validated model fields
                                f"INSERT INTO tracked_links (id, tenant_id, workspace_id, slug, "
                                f"idempotency_key, created_by, {', '.join(columns)}) VALUES "
                                f"(gen_random_uuid(), :t, :w, :slug, :ik, :u, "
                                f"{', '.join(':' + c for c in columns)}) RETURNING {LINK_COLUMNS}"
                            ),
                            {
                                "t": tenant_id,
                                "w": workspace_id,
                                "slug": secrets.token_urlsafe(6),
                                "ik": idempotency_key,
                                "u": context.user_id,
                                **fields,
                            },
                        )
                    ).one()
                break
            except IntegrityError as exc:
                if "slug" not in str(exc.orig):
                    raise IdempotencyConflictError from exc
        else:  # pragma: no cover
            raise AnalyticsError("slug_unavailable", 503)
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=context.user_id,
            action="analytics.link.create",
            resource_type="tracked_link",
            resource_id=row.id,
            idempotency_key=idempotency_key,
        )
        return _link_dict(row, base_url), False


async def list_links(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    base_url: str,
    status: str | None,
    product_id: UUID | None,
    limit: int = 200,
    cursor: str | None = None,
) -> Page:
    await _authorize(session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ)
    after = decode_time_id(cursor)
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    f"SELECT {LINK_COLUMNS} FROM tracked_links WHERE tenant_id = :t "
                    "AND workspace_id = :w AND (CAST(:s AS text) IS NULL OR status = :s) "
                    "AND (CAST(:p AS uuid) IS NULL OR product_id = :p) "
                    "AND (CAST(:ca AS timestamptz) IS NULL "
                    "OR (created_at, id) < (CAST(:ca AS timestamptz), CAST(:ci AS uuid))) "
                    "ORDER BY created_at DESC, id DESC LIMIT :n"
                ),
                {
                    "t": tenant_id,
                    "w": workspace_id,
                    "s": status,
                    "p": product_id,
                    "ca": after[0] if after else None,
                    "ci": after[1] if after else None,
                    "n": limit + 1,
                },
            )
        ).all()
        return make_page(
            rows, limit, [_link_dict(row, base_url) for row in rows],
            lambda r: (r.created_at, r.id),
        )  # fmt: skip


async def _link_row(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, link_id: UUID, *, lock: bool = False
) -> Any:
    row = (
        await session.execute(
            text(
                f"SELECT {LINK_COLUMNS} FROM tracked_links WHERE id = :id AND tenant_id = :t "
                f"AND workspace_id = :w{' FOR UPDATE' if lock else ''}"
            ),
            {"id": link_id, "t": tenant_id, "w": workspace_id},
        )
    ).first()
    if row is None:
        raise AnalyticsError("link_not_found", 404)
    return row


async def get_link(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    link_id: UUID,
    *,
    base_url: str,
) -> dict[str, Any]:
    await _authorize(session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ)
    async with tenant_transaction(session, tenant_id, workspace_id):
        return _link_dict(await _link_row(session, tenant_id, workspace_id, link_id), base_url)


async def update_link(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    link_id: UUID,
    *,
    version: int,
    changes: dict[str, Any],
    idempotency_key: str,
    base_url: str,
) -> tuple[dict[str, Any], str, bool]:
    context = await _authorize(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = await _link_row(session, tenant_id, workspace_id, link_id, lock=True)
        if row.last_mutation_key == idempotency_key:
            return _link_dict(row, base_url), row.slug, True
        if row.version != version:
            raise AnalyticsError("version_conflict", 409)
        if "product_id" in changes:
            await _require_product(session, tenant_id, workspace_id, changes["product_id"])
        updated = await _apply_update(
            session,
            "tracked_links",
            LINK_COLUMNS,
            LINK_UPDATABLE,
            row.id,
            tenant_id,
            changes,
            idempotency_key,
        )
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=context.user_id,
            action="analytics.link.update",
            resource_type="tracked_link",
            resource_id=row.id,
            idempotency_key=idempotency_key,
        )
        return _link_dict(updated, base_url), row.slug, False


async def delete_link(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    link_id: UUID,
    *,
    idempotency_key: str,
) -> str | None:
    context = await _authorize(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        deleted = (
            await session.execute(
                text(
                    "DELETE FROM tracked_links WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w RETURNING id, slug"
                ),
                {"id": link_id, "t": tenant_id, "w": workspace_id},
            )
        ).first()
        if deleted is None:
            return None
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=context.user_id,
            action="analytics.link.delete",
            resource_type="tracked_link",
            resource_id=deleted.id,
            idempotency_key=idempotency_key,
        )
        return deleted.slug


async def link_stats(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    link_id: UUID,
    date_from: date | None,
    date_to: date | None,
) -> dict[str, Any]:
    await _authorize(session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ)
    start, end = resolve_range(date_from, date_to)
    raw_floor = datetime.now(UTC).date() - timedelta(days=RAW_CLICK_RETENTION_DAYS - 1)
    async with tenant_transaction(session, tenant_id, workspace_id):
        link = await _link_row(session, tenant_id, workspace_id, link_id)
        clicks: dict[date, dict[str, int]] = {}
        raw_start = max(start, raw_floor)
        if raw_start <= end:
            rows = await session.execute(
                text(
                    "SELECT (clicked_at AT TIME ZONE 'UTC')::date AS day, count(*) AS clicks, "
                    "count(DISTINCT visitor_hash) AS uniques FROM tracked_link_clicks "
                    "WHERE tenant_id = :t AND link_id = :l AND clicked_at >= :lo "
                    "AND clicked_at < :hi GROUP BY 1"
                ),
                {
                    "t": tenant_id,
                    "l": link_id,
                    "lo": day_start(raw_start),
                    "hi": day_start(end + timedelta(days=1)),
                },
            )
            for row in rows:
                clicks[row.day] = {"clicks": row.clicks, "unique_visitors": row.uniques}
        referrers: dict[str, int] = {}
        if raw_start <= end:
            ref_rows = await session.execute(
                text(
                    "SELECT referrer_host, count(*) AS n FROM tracked_link_clicks "
                    "WHERE tenant_id = :t AND link_id = :l AND clicked_at >= :lo "
                    "AND clicked_at < :hi AND referrer_host IS NOT NULL "
                    "GROUP BY 1 ORDER BY n DESC, 1 LIMIT 10"
                ),
                {
                    "t": tenant_id,
                    "l": link_id,
                    "lo": day_start(raw_start),
                    "hi": day_start(end + timedelta(days=1)),
                },
            )
            referrers = {row.referrer_host: row.n for row in ref_rows}
        attribution = await session.execute(
            text(
                "SELECT day, sum(clicks) AS clicks, sum(visits) AS visits "
                "FROM analytics_attribution_daily WHERE tenant_id = :t AND link_id = :l "
                "AND kind = 'link' AND day >= :a AND day <= :b GROUP BY day"
            ),
            {"t": tenant_id, "l": link_id, "a": start, "b": end},
        )
        visits: dict[date, int] = {}
        for row in attribution:
            visits[row.day] = int(row.visits)
            if row.day < raw_floor:
                clicks[row.day] = {"clicks": int(row.clicks), "unique_visitors": 0}
    series = []
    totals = {"clicks": 0, "visits": 0}
    day = start
    while day <= end:
        value = clicks.get(day, {"clicks": 0, "unique_visitors": 0})
        series.append(
            {
                "day": day,
                "clicks": value["clicks"],
                "unique_visitors": value["unique_visitors"],
                "visits": visits.get(day, 0),
            }
        )
        totals["clicks"] += value["clicks"]
        totals["visits"] += visits.get(day, 0)
        day += timedelta(days=1)
    return {
        "link_id": link_id,
        "slug": link.slug,
        "from": start,
        "to": end,
        "totals": totals,
        "timeseries": series,
        "referrers": [{"key": k, "count": v} for k, v in referrers.items()],
        "notes": [
            "clicks exclude bots; visits are pageviews carrying utm_id equal to the link slug.",
            f"unique_visitors is per day and only available for the last "
            f"{RAW_CLICK_RETENTION_DAYS} days; visits refresh hourly.",
        ],
    }
