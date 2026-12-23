# ruff: noqa: E501, S608 - SQL fragments below are module constants or whitelisted identifiers
"""Email campaigns: drafts from manual text or approved newsletter content, scheduling, stats."""

import importlib
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal
from app.core.config import Settings
from app.core.jobs import Publisher, enqueue_job
from app.core.pagination import InvalidCursorError, decode_time_id, make_page
from app.email import schemas
from app.email.db import audit, authorize, idem_insert, load_delivery, row_dict, tx
from app.email.errors import EmailError, not_found
from app.email.security import email_keys
from app.email.service import READ, WRITE

_SELECT = (
    "SELECT id, name, subject, preheader, body_text, content_asset_id, list_id, status, "
    "scheduled_at, started_at, finished_at, last_error_code, version, created_at, updated_at "
    "FROM email_campaigns WHERE tenant_id = :t AND workspace_id = :w"
)
MAX_SCHEDULE_AHEAD = timedelta(days=365)


def _body_from_content(body: Any) -> str:
    if isinstance(body, str):
        return body
    if isinstance(body, dict):
        for key in ("body", "text", "content", "markdown"):
            value = body.get(key)
            if isinstance(value, str) and value.strip():
                return value
        parts = [v for v in body.values() if isinstance(v, str) and v.strip()]
        if parts:
            return "\n\n".join(parts)
    raise EmailError("content_body_unreadable", 422)


async def newsletter_body(session: AsyncSession, t: UUID, w: UUID, asset_id: UUID) -> str:
    """Body of an approved ``newsletter`` content asset (docs/CONTENT.md), fail closed."""
    try:
        content = importlib.import_module("app.content.service")
    except ModuleNotFoundError as exc:
        raise EmailError("content_unavailable", 501) from exc
    try:
        publishable = await content.get_publishable_version(session, t, w, asset_id)
    except content.NotPublishableError as exc:
        raise EmailError(f"content_{exc}"[:60] or "content_not_publishable", 409) from exc
    if getattr(publishable, "format", None) != "newsletter":
        raise EmailError("content_format_mismatch", 422)
    return _body_from_content(publishable.body)


async def create_campaign(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    body: schemas.CampaignCreate,
    key: str,
) -> tuple[dict[str, Any], bool]:
    ctx = await authorize(session, identity, t, w, WRITE)
    if (body.body_text is None) == (body.content_asset_id is None):
        raise EmailError("body_or_content_required", 422)
    text_body = body.body_text
    if body.content_asset_id is not None:
        text_body = await newsletter_body(session, t, w, body.content_asset_id)
    async with tx(session, t, w):
        found = (
            await session.execute(
                text(
                    "SELECT 1 FROM email_lists WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                ),
                {"id": body.list_id, "t": t, "w": w},
            )
        ).first()
        if found is None:
            raise EmailError("list_not_found", 404)
        campaign_id, created = await idem_insert(
            session,
            "email_campaigns",
            {
                "tenant_id": t,
                "workspace_id": w,
                "name": body.name,
                "subject": body.subject,
                "preheader": body.preheader,
                "body_text": text_body,
                "content_asset_id": body.content_asset_id,
                "list_id": body.list_id,
                "created_by": ctx.user_id,
                "idempotency_key": key,
            },
        )
        if created:
            await audit(session, ctx, "email.campaign.created", "email_campaign", campaign_id, key)
        row = (
            await session.execute(
                text(_SELECT + " AND id = :id"), {"t": t, "w": w, "id": campaign_id}
            )
        ).one()
    return row_dict(row), created


async def list_campaigns(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    status: str | None,
    limit: int,
    offset: int,
    cursor: str | None = None,
) -> dict[str, Any]:
    await authorize(session, identity, t, w, READ)
    try:
        after = decode_time_id(cursor)
    except InvalidCursorError as exc:
        raise EmailError("invalid_cursor", 422) from exc
    clause = " AND status = :status" if status else ""
    params: dict[str, Any] = {"t": t, "w": w, "status": status, "limit": limit + 1}
    if after:
        clause += " AND (created_at, id) < (:ca, :ci)"
        params["ca"], params["ci"] = after
        params["offset"] = 0
    else:
        params["offset"] = offset
    async with tx(session, t, w):
        rows = (
            await session.execute(
                text(
                    _SELECT.replace("body_text, ", "")
                    + clause
                    + " ORDER BY created_at DESC, id DESC LIMIT :limit OFFSET :offset"
                ),
                params,
            )
        ).all()
    page = make_page(rows, limit, [row_dict(r) for r in rows], lambda r: (r.created_at, r.id))
    return {"items": list(page), "limit": limit, "offset": offset, "next_cursor": page.next_cursor}


async def get_campaign(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID, campaign_id: UUID
) -> dict[str, Any]:
    await authorize(session, identity, t, w, READ)
    async with tx(session, t, w):
        row = (
            await session.execute(
                text(_SELECT + " AND id = :id"), {"t": t, "w": w, "id": campaign_id}
            )
        ).one_or_none()
    if row is None:
        raise not_found()
    return row_dict(row)


async def update_campaign(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    campaign_id: UUID,
    body: schemas.CampaignUpdate,
    key: str,
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, WRITE)
    changes = body.model_dump(exclude_unset=True, exclude={"version"})
    if not changes or any(
        changes.get(name, "x") is None for name in ("name", "subject", "list_id", "body_text")
    ):
        raise EmailError("no_changes", 422)
    assignments = ", ".join(f"{column} = :{column}" for column in changes)
    async with tx(session, t, w):
        row = (
            await session.execute(
                text(
                    f"UPDATE email_campaigns SET {assignments}, version = version + 1, "
                    "updated_at = now(), content_asset_id = CASE WHEN CAST(:body_set AS boolean) "
                    "THEN NULL ELSE content_asset_id END WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w AND status = 'draft' AND version = :version RETURNING id"
                ),
                {
                    **changes,
                    "body_set": "body_text" in changes,
                    "id": campaign_id,
                    "t": t,
                    "w": w,
                    "version": body.version,
                },
            )
        ).one_or_none()
        if row is None:
            await _raise_state_error(session, t, w, campaign_id)
        await audit(session, ctx, "email.campaign.updated", "email_campaign", campaign_id, key)
        out = (
            await session.execute(
                text(_SELECT + " AND id = :id"), {"t": t, "w": w, "id": campaign_id}
            )
        ).one()
    return row_dict(out)


async def _raise_state_error(session: AsyncSession, t: UUID, w: UUID, campaign_id: UUID) -> None:
    exists = (
        await session.execute(
            text(
                "SELECT 1 FROM email_campaigns WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
            ),
            {"id": campaign_id, "t": t, "w": w},
        )
    ).first()
    raise not_found() if exists is None else EmailError("campaign_not_editable", 409)


async def delete_campaign(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    campaign_id: UUID,
    key: str,
) -> None:
    ctx = await authorize(session, identity, t, w, WRITE)
    async with tx(session, t, w):
        row = (
            await session.execute(
                text(
                    "DELETE FROM email_campaigns WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w AND status IN ('draft', 'cancelled') RETURNING id"
                ),
                {"id": campaign_id, "t": t, "w": w},
            )
        ).one_or_none()
        if row is None:
            await _raise_state_error(session, t, w, campaign_id)
        await audit(session, ctx, "email.campaign.deleted", "email_campaign", campaign_id, key)


async def schedule_campaign(
    session: AsyncSession,
    settings: Settings,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    campaign_id: UUID,
    body: schemas.CampaignSchedule,
    key: str,
    *,
    publisher: Publisher | None = None,
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, WRITE)
    now = datetime.now(UTC)
    run_at = body.scheduled_at or now
    if run_at.tzinfo is None:
        raise EmailError("scheduled_at_timezone_required", 422)
    if run_at - now > MAX_SCHEDULE_AHEAD:
        raise EmailError("scheduled_at_too_far", 422)
    run_at = max(run_at, now)
    # Fail early and closed: a campaign cannot be scheduled without a complete sender identity.
    await load_delivery(session, t, w, email_keys(settings))
    async with tx(session, t, w):
        current = (
            await session.execute(
                text(
                    "SELECT status, version, content_asset_id FROM email_campaigns "
                    "WHERE id = :id AND tenant_id = :t AND workspace_id = :w FOR UPDATE"
                ),
                {"id": campaign_id, "t": t, "w": w},
            )
        ).one_or_none()
    if current is None:
        raise not_found()
    replay = current.status == "scheduled" and current.version == body.version + 1
    if not replay:
        if current.status != "draft":
            raise EmailError("campaign_not_schedulable", 409)
        if current.version != body.version:
            raise EmailError("version_conflict", 409)
        if current.content_asset_id is not None:
            await newsletter_body(session, t, w, current.content_asset_id)
        async with tx(session, t, w):
            await session.execute(
                text(
                    "UPDATE email_campaigns SET status = 'scheduled', scheduled_at = :at, "
                    "version = version + 1, updated_at = now() WHERE id = :id "
                    "AND tenant_id = :t AND workspace_id = :w AND status = 'draft'"
                ),
                {"at": run_at, "id": campaign_id, "t": t, "w": w},
            )
            await audit(
                session, ctx, "email.campaign.scheduled", "email_campaign", campaign_id, key
            )
    await enqueue_job(
        session, t, w, "email.send_campaign", {"campaign_id": str(campaign_id)},
        f"email-campaign:{campaign_id}:start", actor_user_id=None, run_at=run_at,
        publisher=publisher,
    )  # fmt: skip
    return await get_campaign(session, identity, t, w, campaign_id)


async def cancel_campaign(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    campaign_id: UUID,
    key: str,
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, WRITE)
    async with tx(session, t, w):
        current = (
            await session.execute(
                text(
                    "SELECT status FROM email_campaigns WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w FOR UPDATE"
                ),
                {"id": campaign_id, "t": t, "w": w},
            )
        ).one_or_none()
        if current is None:
            raise not_found()
        if current.status not in ("draft", "scheduled", "sending", "cancelled"):
            raise EmailError("campaign_not_cancellable", 409)
        if current.status != "cancelled":
            await session.execute(
                text(
                    "UPDATE email_campaigns SET status = 'cancelled', finished_at = now(), "
                    "version = version + 1, updated_at = now() WHERE id = :id AND tenant_id = :t"
                ),
                {"id": campaign_id, "t": t},
            )
            await session.execute(
                text(
                    "UPDATE email_messages SET status = 'skipped', skip_reason = 'cancelled', "
                    "updated_at = now() WHERE campaign_id = :id AND tenant_id = :t "
                    "AND status = 'pending'"
                ),
                {"id": campaign_id, "t": t},
            )
        await audit(session, ctx, "email.campaign.cancelled", "email_campaign", campaign_id, key)
    return await get_campaign(session, identity, t, w, campaign_id)


async def campaign_stats(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID, campaign_id: UUID
) -> dict[str, Any]:
    await authorize(session, identity, t, w, READ)
    params = {"id": campaign_id, "t": t, "w": w}
    async with tx(session, t, w):
        campaign = (
            await session.execute(
                text(
                    "SELECT status FROM email_campaigns WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                ),
                params,
            )
        ).one_or_none()
        if campaign is None:
            raise not_found()
        messages = (
            await session.execute(
                text(
                    "SELECT status, count(*) AS n FROM email_messages WHERE campaign_id = :id "
                    "AND tenant_id = :t AND workspace_id = :w GROUP BY status"
                ),
                params,
            )
        ).all()
        skipped = (
            await session.execute(
                text(
                    "SELECT skip_reason, count(*) AS n FROM email_messages WHERE campaign_id = :id "
                    "AND tenant_id = :t AND workspace_id = :w AND status = 'skipped' "
                    "GROUP BY skip_reason"
                ),
                params,
            )
        ).all()
        events = (
            await session.execute(
                text(
                    "SELECT e.type, count(*) AS n FROM email_events e JOIN email_messages m "
                    "ON m.id = e.message_id AND m.tenant_id = e.tenant_id "
                    "WHERE m.campaign_id = :id AND e.tenant_id = :t AND e.workspace_id = :w "
                    "GROUP BY e.type"
                ),
                params,
            )
        ).all()
    by_status = {r.status: r.n for r in messages}
    return {
        "status": campaign.status,
        "recipients": sum(by_status.values()),
        "messages": {
            name: by_status.get(name, 0)
            for name in ("pending", "sending", "sent", "failed", "skipped")
        },
        "skipped_reasons": {r.skip_reason or "unknown": r.n for r in skipped},
        "events": {r.type: r.n for r in events},
    }
