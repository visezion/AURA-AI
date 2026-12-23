# ruff: noqa: E501, S608 - SQL fragments below are module constants or whitelisted identifiers
"""Worker-side delivery: double opt-in emails and campaign sends with per-message checks.

Before every campaign message the worker re-checks (in this order): campaign still sending,
emergency stop for ``publishing``, granted consent for the list purpose, tenant-wide
suppression, the ``emails.monthly`` entitlement and the per-tenant send rate. Messages are
unique per (campaign, contact), so retries and continuation jobs never double-send.
"""

import asyncio
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

from redis.exceptions import RedisError
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.cache import get_cache, tenant_only_key
from app.core.config import Settings
from app.core.emergency import is_stopped_in_transaction
from app.core.entitlements import (
    EntitlementDeniedError,
    IdempotencyConflictError,
    commit_reservation,
    reserve_quota,
)
from app.core.jobs import JobPermanentError, JobRetryableError, enqueue_job
from app.core.ratelimit import BUCKET_SCRIPT
from app.core.tenancy import tenant_transaction
from app.email.compose import build_message
from app.email.db import CONSENT_GRANTED_SQL, Delivery, load_delivery, make_transport, public_url
from app.email.errors import EmailError
from app.email.security import EmailKeys, email_keys, log_ref, token_digest
from app.email.transport import TransportError
from app.models import StopCapability

logger = logging.getLogger("aura.email")
STALE_SENDING = timedelta(minutes=15)
MAX_RATE_WAIT_SECONDS = 120
SessionFactory = async_sessionmaker[AsyncSession]
Limiter = Callable[[UUID], Awaitable[int]]
Sleeper = Callable[[float], Awaitable[None]]


def default_limiter(settings: Settings) -> Limiter:
    async def wait_seconds(tenant_id: UUID) -> int:
        per_minute = settings.email_tenant_sends_per_minute
        try:
            allowed, retry = await get_cache().eval(  # type: ignore[misc]
                BUCKET_SCRIPT,
                1,
                tenant_only_key(tenant_id, "emailrl", "send"),
                per_minute,
                per_minute / 60.0,
                1,
            )
        except (RedisError, OSError):
            return 5  # fail closed: never send without a working limiter
        return 0 if allowed else max(1, int(retry))

    return wait_seconds


async def _await_rate(limiter: Limiter, sleep: Sleeper, tenant_id: UUID) -> None:
    waited = 0
    while (delay := await limiter(tenant_id)) > 0:
        step = min(delay, 10)
        waited += step
        if waited > MAX_RATE_WAIT_SECONDS:
            raise JobRetryableError("rate_limited")
        await sleep(step)


class _QuotaExhaustedError(Exception):
    pass


# ----------------------------------------------------------------------------- confirmations
_PENDING_SQL = (
    "SELECT c.id AS consent_id, c.contact_id, c.purpose, c.evidence, ct.email, ct.email_hash "
    "FROM consents c JOIN contacts ct ON ct.id = c.contact_id AND ct.tenant_id = c.tenant_id "
    "WHERE c.tenant_id = :t AND c.workspace_id = :w AND c.status = 'pending' "
    "AND (c.id = CAST(:cid AS uuid) OR c.evidence->>'import_id' = CAST(:iid AS text)) "
    "AND c.seq = (SELECT max(c2.seq) FROM consents c2 WHERE c2.tenant_id = c.tenant_id "
    "AND c2.contact_id = c.contact_id AND c2.purpose = c.purpose) "
    "AND NOT EXISTS (SELECT 1 FROM email_tokens tk WHERE tk.tenant_id = c.tenant_id "
    "AND tk.consent_id = c.id) "
    "AND NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.tenant_id = c.tenant_id "
    "AND s.email_hash = ct.email_hash) ORDER BY c.seq LIMIT 100"
)


def _valid_uuid(value: Any) -> UUID | None:
    try:
        return UUID(str(value))
    except (ValueError, TypeError):
        return None


async def send_confirmations(
    session_factory: SessionFactory,
    settings: Settings,
    tenant_id: UUID,
    workspace_id: UUID,
    payload: dict[str, Any],
    *,
    limiter: Limiter | None = None,
    sleep: Sleeper = asyncio.sleep,
) -> int:
    """Send double opt-in emails for one consent or every pending consent of an import."""
    keys = email_keys(settings)
    limiter = limiter or default_limiter(settings)
    t, w = tenant_id, workspace_id
    async with session_factory() as session:
        try:
            delivery = await load_delivery(session, t, w, keys)
        except EmailError as exc:
            raise JobPermanentError(exc.code) from exc
    transport = make_transport(delivery.smtp)
    seen: set[UUID] = set()
    sent = 0
    transient = False
    while True:
        async with session_factory() as session:
            async with tenant_transaction(session, t, w):
                rows = (
                    await session.execute(
                        text(_PENDING_SQL),
                        {
                            "t": t,
                            "w": w,
                            "cid": payload.get("consent_id"),
                            "iid": payload.get("import_id"),
                        },
                    )
                ).all()
        rows = [r for r in rows if r.consent_id not in seen]
        if not rows:
            break
        for row in rows:
            seen.add(row.consent_id)
            await _await_rate(limiter, sleep, t)
            outcome = await _send_one_confirmation(
                session_factory, settings, keys, delivery, transport, t, w, row
            )
            sent += outcome == "sent"
            transient = transient or outcome == "retry"
    if transient:
        raise JobRetryableError("transient_send_failure")
    return sent


async def _send_one_confirmation(
    session_factory: SessionFactory,
    settings: Settings,
    keys: EmailKeys,
    delivery: Delivery,
    transport: Any,
    t: UUID,
    w: UUID,
    row: Any,
) -> str:
    token = keys.mint_token("confirm", settings.email_token_ttl_hours * 3600)
    form_id = _valid_uuid((row.evidence or {}).get("form_id"))
    version = (row.evidence or {}).get("consent_text_version")
    async with session_factory() as session:
        async with tenant_transaction(session, t, w):
            consent_text = None
            if form_id and version:
                forms = (
                    await session.execute(
                        text(
                            "SELECT consent_texts FROM signup_forms WHERE id = :f AND tenant_id = :t"
                        ),
                        {"f": form_id, "t": t},
                    )
                ).one_or_none()
                consent_text = (forms.consent_texts or {}).get(version) if forms else None
            await session.execute(
                text(
                    "INSERT INTO email_tokens (id, tenant_id, workspace_id, token_hash, purpose, "
                    "contact_id, consent_id, form_id, expires_at) VALUES (gen_random_uuid(), :t, "
                    ":w, :h, 'confirm', :c, :consent, :f, :exp)"
                ),
                {
                    "t": t,
                    "w": w,
                    "h": token_digest(token),
                    "c": row.contact_id,
                    "consent": row.consent_id,
                    "f": form_id,
                    "exp": datetime.now(UTC) + timedelta(hours=settings.email_token_ttl_hours),
                },
            )
    intro = consent_text or (
        f"{delivery.sender.name} added your address to a mailing list and asks you to "
        "confirm that you want to receive email."
    )
    body = (
        f"Please confirm your subscription.\n\n{intro}\n\nConfirm: "
        f"{public_url(settings, 'confirm', token)}\n\nIf you did not request this, ignore this "
        "message; you will not be subscribed."
    )
    message = build_message(
        sender=delivery.sender,
        to_email=row.email,
        subject="Please confirm your subscription",
        preheader=None,
        body_text=body,
        unsubscribe_url=None,
    )
    try:
        await transport.send(message)
    except TransportError as exc:
        logger.warning(
            "confirmation send failed",
            extra={"error_code": exc.code, "ref": log_ref(row.email_hash)},
        )
        if not exc.permanent:
            async with session_factory() as session:
                async with tenant_transaction(session, t, w):
                    await session.execute(
                        text("DELETE FROM email_tokens WHERE token_hash = :h AND tenant_id = :t"),
                        {"h": token_digest(token), "t": t},
                    )
            return "retry"
        return "failed"
    return "sent"


# -------------------------------------------------------------------------------- campaigns
async def _set_campaign(
    session_factory: SessionFactory,
    t: UUID,
    w: UUID,
    campaign_id: UUID,
    status: str,
    code: str | None,
) -> None:
    async with session_factory() as session:
        async with tenant_transaction(session, t, w):
            await session.execute(
                text(
                    "UPDATE email_campaigns SET status = :s, last_error_code = :c, "
                    "finished_at = CASE WHEN CAST(:done AS boolean) THEN now() ELSE finished_at END, "
                    "updated_at = now() WHERE id = :id AND tenant_id = :t AND status IN ('scheduled', 'sending')"
                ),
                {
                    "s": status,
                    "done": status in ("sent", "failed"),
                    "c": code,
                    "id": campaign_id,
                    "t": t,
                },
            )


async def run_campaign(
    session_factory: SessionFactory,
    settings: Settings,
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    *,
    limiter: Limiter | None = None,
    sleep: Sleeper = asyncio.sleep,
) -> str:
    """Send pending messages of a campaign; returns ``done``, ``continued`` or ``stopped``."""
    keys = email_keys(settings)
    limiter = limiter or default_limiter(settings)
    t, w = tenant_id, workspace_id
    async with session_factory() as session:
        async with tenant_transaction(session, t, w):
            campaign = (
                await session.execute(
                    text(
                        "UPDATE email_campaigns SET status = 'sending', "
                        "started_at = COALESCE(started_at, now()), updated_at = now() "
                        "WHERE id = :id AND tenant_id = :t AND workspace_id = :w "
                        "AND status IN ('scheduled', 'sending') "
                        "RETURNING subject, preheader, body_text, list_id, scheduled_at"
                    ),
                    {"id": campaign_id, "t": t, "w": w},
                )
            ).one_or_none()
            if campaign is None:
                return "stopped"
            purpose = (
                await session.execute(
                    text("SELECT purpose FROM email_lists WHERE id = :l AND tenant_id = :t"),
                    {"l": campaign.list_id, "t": t},
                )
            ).scalar_one_or_none()
            if purpose is None:
                purpose = ""
            await session.execute(
                text(
                    "UPDATE email_messages SET status = 'pending', updated_at = now() "
                    "WHERE campaign_id = :id AND tenant_id = :t AND status = 'sending' "
                    "AND updated_at < :stale"
                ),
                {"id": campaign_id, "t": t, "stale": datetime.now(UTC) - STALE_SENDING},
            )
            await session.execute(
                text(
                    "INSERT INTO email_messages (id, tenant_id, workspace_id, campaign_id, contact_id) "
                    "SELECT gen_random_uuid(), m.tenant_id, m.workspace_id, :id, m.contact_id "
                    "FROM email_list_members m WHERE m.tenant_id = :t AND m.workspace_id = :w "
                    "AND m.list_id = :l ON CONFLICT (campaign_id, contact_id) DO NOTHING"
                ),
                {"id": campaign_id, "t": t, "w": w, "l": campaign.list_id},
            )
    if campaign.scheduled_at and campaign.scheduled_at > datetime.now(UTC) + timedelta(seconds=30):
        raise JobRetryableError("not_due")
    try:
        async with session_factory() as session:
            delivery = await load_delivery(session, t, w, keys)
    except EmailError as exc:
        await _set_campaign(session_factory, t, w, campaign_id, "failed", exc.code)
        raise JobPermanentError(exc.code) from exc
    transport = make_transport(delivery.smtp)

    seen: set[UUID] = set()
    processed = 0
    transient = False
    try:
        while processed < settings.email_max_messages_per_run:
            async with session_factory() as session:
                async with tenant_transaction(session, t, w):
                    status = (
                        await session.execute(
                            text(
                                "SELECT status FROM email_campaigns WHERE id = :id AND tenant_id = :t"
                            ),
                            {"id": campaign_id, "t": t},
                        )
                    ).scalar_one_or_none()
                    if status != "sending":
                        return "stopped"
                    try:
                        stopped = await is_stopped_in_transaction(
                            session, t, StopCapability.PUBLISHING
                        )
                    except Exception:
                        stopped = True  # unknown state fails closed
                    if stopped:
                        raise JobRetryableError("emergency_stop")
                    claimed = (
                        await session.execute(
                            text(
                                "UPDATE email_messages SET status = 'sending', "
                                "attempts = attempts + 1, updated_at = now() WHERE id IN ("
                                "SELECT id FROM email_messages WHERE campaign_id = :id "
                                "AND tenant_id = :t AND status = 'pending' AND id <> ALL(:seen) "
                                "ORDER BY created_at, id LIMIT :n FOR UPDATE SKIP LOCKED) "
                                "RETURNING id, contact_id, attempts"
                            ),
                            {
                                "id": campaign_id,
                                "t": t,
                                "seen": list(seen),
                                "n": min(
                                    settings.email_send_batch_size,
                                    settings.email_max_messages_per_run - processed,
                                ),
                            },
                        )
                    ).all()
            if not claimed:
                break
            for message in claimed:
                seen.add(message.id)
                processed += 1
                outcome = await _send_one(
                    session_factory, settings, keys, delivery, transport, limiter, sleep,
                    t, w, campaign_id, campaign, purpose, message,
                )  # fmt: skip
                transient = transient or outcome == "retry"
    except _QuotaExhaustedError:
        async with session_factory() as session:
            async with tenant_transaction(session, t, w):
                await session.execute(
                    text(
                        "UPDATE email_messages SET status = 'skipped', skip_reason = 'quota_exceeded', "
                        "updated_at = now() WHERE campaign_id = :id AND tenant_id = :t "
                        "AND status IN ('pending', 'sending')"
                    ),
                    {"id": campaign_id, "t": t},
                )
        await _set_campaign(session_factory, t, w, campaign_id, "failed", "quota_exceeded")
        return "done"

    async with session_factory() as session:
        async with tenant_transaction(session, t, w):
            counts = (
                await session.execute(
                    text(
                        "SELECT count(*) FILTER (WHERE status IN ('pending', 'sending')) AS open, "
                        "count(*) FILTER (WHERE status NOT IN ('pending', 'sending')) AS closed "
                        "FROM email_messages WHERE campaign_id = :id AND tenant_id = :t"
                    ),
                    {"id": campaign_id, "t": t},
                )
            ).one()
    if counts.open == 0:
        await _set_campaign(session_factory, t, w, campaign_id, "sent", None)
        return "done"
    if transient:
        raise JobRetryableError("transient_send_failure")
    async with session_factory() as session:
        await enqueue_job(
            session, t, w, "email.send_campaign", {"campaign_id": str(campaign_id)},
            f"email-campaign:{campaign_id}:cont:{counts.closed}", actor_user_id=None,
        )  # fmt: skip
    return "continued"


async def _mark(
    session_factory: SessionFactory,
    t: UUID,
    w: UUID,
    message_id: UUID,
    status: str,
    *,
    reason: str | None = None,
    code: str | None = None,
    provider_id: str | None = None,
) -> None:
    async with session_factory() as session:
        async with tenant_transaction(session, t, w):
            await session.execute(
                text(
                    "UPDATE email_messages SET status = :s, skip_reason = :r, error_code = :c, "
                    "provider_message_id = COALESCE(:p, provider_message_id), "
                    "sent_at = CASE WHEN CAST(:is_sent AS boolean) THEN now() ELSE sent_at END, updated_at = now() "
                    "WHERE id = :id AND tenant_id = :t"
                ),
                {
                    "s": status,
                    "is_sent": status == "sent",
                    "r": reason,
                    "c": code,
                    "p": provider_id,
                    "id": message_id,
                    "t": t,
                },
            )


async def _send_one(
    session_factory: SessionFactory,
    settings: Settings,
    keys: EmailKeys,
    delivery: Delivery,
    transport: Any,
    limiter: Limiter,
    sleep: Sleeper,
    t: UUID,
    w: UUID,
    campaign_id: UUID,
    campaign: Any,
    purpose: str,
    message: Any,
) -> str:
    async with session_factory() as session:
        async with tenant_transaction(session, t, w):
            check = (
                await session.execute(
                    text(
                        "SELECT ct.email, ct.email_hash, EXISTS (SELECT 1 FROM suppressions s "
                        "WHERE s.tenant_id = ct.tenant_id AND s.email_hash = ct.email_hash) "
                        "AS suppressed, "
                        + CONSENT_GRANTED_SQL.format(contact="ct.id")
                        + " AS consented FROM contacts ct WHERE ct.id = :c AND ct.tenant_id = :tenant_id"
                    ),
                    {"c": message.contact_id, "tenant_id": t, "purpose": purpose},
                )
            ).one_or_none()
    if check is None:
        return "skipped"
    if check.suppressed:
        await _mark(session_factory, t, w, message.id, "skipped", reason="suppressed")
        return "skipped"
    if not check.consented:
        await _mark(session_factory, t, w, message.id, "skipped", reason="no_consent")
        return "skipped"

    async with session_factory() as session:
        try:
            reservation = await reserve_quota(
                session, t, w, "emails.monthly", 1, f"email-msg:{message.id}"
            )
        except (EntitlementDeniedError, IdempotencyConflictError) as exc:
            await _mark(session_factory, t, w, message.id, "skipped", reason="quota_exceeded")
            raise _QuotaExhaustedError from exc
    await _await_rate(limiter, sleep, t)

    unsubscribe_token = keys.mint_token(
        "unsubscribe", settings.email_unsubscribe_token_ttl_days * 86400
    )
    async with session_factory() as session:
        async with tenant_transaction(session, t, w):
            await session.execute(
                text(
                    "INSERT INTO email_tokens (id, tenant_id, workspace_id, token_hash, purpose, "
                    "contact_id, expires_at) VALUES (gen_random_uuid(), :t, :w, :h, 'unsubscribe', "
                    ":c, :exp)"
                ),
                {
                    "t": t,
                    "w": w,
                    "h": token_digest(unsubscribe_token),
                    "c": message.contact_id,
                    "exp": datetime.now(UTC)
                    + timedelta(days=settings.email_unsubscribe_token_ttl_days),
                },
            )
    mime = build_message(
        sender=delivery.sender,
        to_email=check.email,
        subject=campaign.subject,
        preheader=campaign.preheader,
        body_text=campaign.body_text,
        unsubscribe_url=public_url(settings, "unsubscribe", unsubscribe_token),
        unsubscribe_mailto=f"mailto:{delivery.sender.email}?subject=unsubscribe",
    )
    try:
        provider_id = await transport.send(mime)
    except TransportError as exc:
        logger.warning(
            "campaign send failed", extra={"error_code": exc.code, "ref": log_ref(check.email_hash)}
        )
        if exc.permanent or message.attempts >= settings.email_max_message_attempts:
            await _mark(session_factory, t, w, message.id, "failed", code=exc.code)
            return "failed"
        await _mark(session_factory, t, w, message.id, "pending", code=exc.code)
        return "retry"
    await _mark(session_factory, t, w, message.id, "sent", provider_id=provider_id)
    try:
        async with session_factory() as session:
            await commit_reservation(session, t, w, reservation.reservation_id)
    except EntitlementDeniedError:
        logger.error("usage commit failed", extra={"message_id": str(message.id)})
    return "sent"
