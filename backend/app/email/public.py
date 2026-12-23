# ruff: noqa: E501, S608 - SQL fragments below are module constants or whitelisted identifiers
"""Unauthenticated flows: double opt-in subscribe, confirm, unsubscribe and provider webhooks.

Every response is uniform so callers cannot enumerate tenants, forms, contacts or suppression
state. Tokens are signed, expiring and stored only as hashes.
"""

import hashlib
import hmac
import json
import time
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol
from uuid import UUID, uuid4

from pydantic import ValidationError
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.cache import get_cache, platform_key
from app.core.config import Settings
from app.core.jobs import Publisher, enqueue_job
from app.core.ratelimit import consume
from app.email import schemas
from app.email.db import runtime_role, tx
from app.email.errors import EmailError, not_found
from app.email.leads import create_lead_in_tx
from app.email.security import (
    digest,
    email_keys,
    ip_prefix,
    normalize_email,
    seal_aad,
    token_digest,
)
from app.email.service import upsert_contact

PENDING_RESEND_WINDOW = timedelta(minutes=10)
_SUPPRESS_CONSENTS_SQL = (
    "INSERT INTO consents (id, tenant_id, workspace_id, contact_id, purpose, method, status, "
    "evidence) SELECT gen_random_uuid(), c.tenant_id, c.workspace_id, c.contact_id, c.purpose, "
    "c.method, 'withdrawn', CAST(:e AS jsonb) FROM consents c WHERE c.tenant_id = :t "
    "AND c.contact_id = :c AND c.status IN ('granted', 'pending') AND c.seq = (SELECT "
    "max(c2.seq) FROM consents c2 WHERE c2.tenant_id = c.tenant_id "
    "AND c2.contact_id = c.contact_id AND c2.purpose = c.purpose)"
)


async def throttle(settings: Settings, subject: str) -> None:
    """Per-subject public throttle (in addition to the per-IP middleware bucket)."""
    decision = await consume(get_cache(), settings, subject, "public", "POST")
    if not decision.allowed:
        raise EmailError("rate_limited", 503 if decision.degraded else 429)


async def _resolve_form(session: AsyncSession, token: str) -> Any:
    async with runtime_role(session):
        row = (
            await session.execute(
                text("SELECT * FROM resolve_signup_form(:h)"), {"h": token_digest(token)}
            )
        ).one_or_none()
    if row is None:
        raise not_found()
    return row


async def _resolve_token(session: AsyncSession, token: str) -> Any:
    async with runtime_role(session):
        return (
            await session.execute(
                text("SELECT * FROM resolve_email_token(:h)"), {"h": token_digest(token)}
            )
        ).one_or_none()


async def suppress_contact(
    session: AsyncSession,
    t: UUID,
    w: UUID,
    contact_id: UUID,
    email_hash: str,
    reason: str,
    evidence: dict[str, Any],
) -> None:
    """Append an immutable suppression, withdraw open consents and flag the contact."""
    await session.execute(
        text(
            "INSERT INTO suppressions (id, tenant_id, workspace_id, email_hash, reason) "
            "VALUES (:id, :t, :w, :h, :r) ON CONFLICT (tenant_id, email_hash) DO NOTHING"
        ),
        {"id": uuid4(), "t": t, "w": w, "h": email_hash, "r": reason},
    )
    await session.execute(
        text(
            "UPDATE contacts SET status = 'suppressed', updated_at = now() WHERE id = :c AND tenant_id = :t"
        ),
        {"c": contact_id, "t": t},
    )
    await session.execute(
        text(_SUPPRESS_CONSENTS_SQL),
        {"t": t, "c": contact_id, "e": json.dumps({"reason": reason, **evidence})},
    )


# ------------------------------------------------------------------------------ subscribe
async def subscribe(
    session: AsyncSession,
    settings: Settings,
    form_token: str,
    body: schemas.SubscribeRequest,
    *,
    origin: str | None,
    client_ip: str | None,
    user_agent: str | None,
    publisher: Publisher | None = None,
) -> None:
    """Record a pending consent and queue the double opt-in email; always a uniform outcome."""
    keys = email_keys(settings)
    form = await _resolve_form(session, form_token)
    if origin is not None and origin.rstrip("/") not in form.allowed_origins:
        raise EmailError("origin_denied", 403)
    await throttle(settings, f"form-{form.form_id}")
    consent_text = form.consent_texts.get(body.consent_text_version)
    if consent_text is None:
        raise EmailError("consent_version_unknown", 422)
    email = normalize_email(body.email)
    if email is None:
        raise EmailError("invalid_email", 422)
    t, w = form.tenant_id, form.workspace_id
    email_hash = keys.email_hash(t, email)
    consent_id: UUID | None = None
    async with tx(session, t, w):
        suppressed = (
            await session.execute(
                text("SELECT 1 FROM suppressions WHERE tenant_id = :t AND email_hash = :h"),
                {"t": t, "h": email_hash},
            )
        ).first()
        if suppressed is not None:
            return
        contact_id, _ = await upsert_contact(
            session, t, w, email_hash, email, (body.name or "").strip()[:200] or None, "signup_form"
        )
        await session.execute(
            text(
                "INSERT INTO email_list_members (tenant_id, workspace_id, list_id, contact_id) "
                "VALUES (:t, :w, :l, :c) ON CONFLICT DO NOTHING"
            ),
            {"t": t, "w": w, "l": form.list_id, "c": contact_id},
        )
        latest = (
            await session.execute(
                text(
                    "SELECT status, created_at FROM consents WHERE tenant_id = :t "
                    "AND contact_id = :c AND purpose = :p ORDER BY seq DESC LIMIT 1"
                ),
                {"t": t, "c": contact_id, "p": form.purpose},
            )
        ).one_or_none()
        recent_pending = (
            latest is not None
            and latest.status == "pending"
            and latest.created_at > datetime.now(UTC) - PENDING_RESEND_WINDOW
        )
        if latest is not None and (latest.status == "granted" or recent_pending):
            return
        consent_id = uuid4()
        evidence = {
            "form_id": str(form.form_id),
            "consent_text_version": body.consent_text_version,
            "consent_text_sha256": digest(consent_text),
            "ip_prefix": ip_prefix(client_ip),
            "user_agent_sha256": digest(user_agent),
            "submitted_at": datetime.now(UTC).isoformat(),
        }
        await session.execute(
            text(
                "INSERT INTO consents (id, tenant_id, workspace_id, contact_id, purpose, method, "
                "status, evidence) VALUES (:id, :t, :w, :c, :p, 'double_opt_in', 'pending', "
                "CAST(:e AS jsonb))"
            ),
            {
                "id": consent_id,
                "t": t,
                "w": w,
                "c": contact_id,
                "p": form.purpose,
                "e": json.dumps(evidence),
            },
        )
    await enqueue_job(
        session, t, w, "email.send_confirmations", {"consent_id": str(consent_id)},
        f"email-confirm:{consent_id}", actor_user_id=None, publisher=publisher,
    )  # fmt: skip


# -------------------------------------------------------------------------------- confirm
async def confirm(
    session: AsyncSession,
    settings: Settings,
    token: str,
    *,
    client_ip: str | None,
    user_agent: str | None,
) -> str:
    """Returns ``confirmed``, ``already_confirmed`` or ``invalid`` (never tenant details)."""
    keys = email_keys(settings)
    if not keys.verify_token(token, "confirm"):
        return "invalid"
    row = await _resolve_token(session, token)
    if row is None or row.purpose != "confirm" or row.consent_id is None:
        return "invalid"
    if row.expires_at <= datetime.now(UTC):
        return "invalid"
    t, w = row.tenant_id, row.workspace_id
    async with tx(session, t, w):
        pending = (
            await session.execute(
                text(
                    "SELECT c.contact_id, c.purpose, c.evidence, ct.email_hash FROM consents c "
                    "JOIN contacts ct ON ct.id = c.contact_id AND ct.tenant_id = c.tenant_id "
                    "WHERE c.id = :id AND c.tenant_id = :t"
                ),
                {"id": row.consent_id, "t": t},
            )
        ).one_or_none()
        if pending is None:
            return "invalid"
        if row.used_at is not None:
            return "already_confirmed"
        blocked = (
            await session.execute(
                text("SELECT 1 FROM suppressions WHERE tenant_id = :t AND email_hash = :h"),
                {"t": t, "h": pending.email_hash},
            )
        ).first()
        if blocked is not None:
            return "invalid"
        used = await session.execute(
            text(
                "UPDATE email_tokens SET used_at = now() WHERE id = :id AND tenant_id = :t "
                "AND used_at IS NULL"
            ),
            {"id": row.token_id, "t": t},
        )
        if used.rowcount == 0:
            return "already_confirmed"
        extra = {
            "pending_consent_id": str(row.consent_id),
            "confirmed_at": datetime.now(UTC).isoformat(),
            "confirm_ip_prefix": ip_prefix(client_ip),
            "confirm_user_agent_sha256": digest(user_agent),
        }
        await session.execute(
            text(
                "INSERT INTO consents (id, tenant_id, workspace_id, contact_id, purpose, method, "
                "status, evidence) VALUES (:id, :t, :w, :c, :p, 'double_opt_in', 'granted', "
                "CAST(:e AS jsonb))"
            ),
            {
                "id": uuid4(),
                "t": t,
                "w": w,
                "c": pending.contact_id,
                "p": pending.purpose,
                "e": json.dumps({**pending.evidence, **extra}),
            },
        )
        if row.form_id is not None:
            form = (
                await session.execute(
                    text("SELECT product_id FROM signup_forms WHERE id = :f AND tenant_id = :t"),
                    {"f": row.form_id, "t": t},
                )
            ).one_or_none()
            if form is not None and form.product_id is not None:
                await create_lead_in_tx(
                    session,
                    t,
                    w,
                    pending.contact_id,
                    form.product_id,
                    f"form-confirm:{row.consent_id}",
                )
    return "confirmed"


# ----------------------------------------------------------------------------- unsubscribe
async def unsubscribe(
    session: AsyncSession,
    settings: Settings,
    token: str,
    *,
    client_ip: str | None,
    user_agent: str | None,
) -> str:
    keys = email_keys(settings)
    if not keys.verify_token(token, "unsubscribe"):
        return "invalid"
    row = await _resolve_token(session, token)
    if row is None or row.purpose != "unsubscribe" or row.expires_at <= datetime.now(UTC):
        return "invalid"
    t, w = row.tenant_id, row.workspace_id
    async with tx(session, t, w):
        contact = (
            await session.execute(
                text("SELECT email_hash FROM contacts WHERE id = :c AND tenant_id = :t"),
                {"c": row.contact_id, "t": t},
            )
        ).one_or_none()
        if contact is None:
            return "invalid"
        await suppress_contact(
            session,
            t,
            w,
            row.contact_id,
            contact.email_hash,
            "unsubscribed",
            {"ip_prefix": ip_prefix(client_ip), "user_agent_sha256": digest(user_agent)},
        )
    return "unsubscribed"


# ------------------------------------------------------------------------------- webhooks
WEBHOOK_TOLERANCE_SECONDS = 300
WEBHOOK_REPLAY_TTL_SECONDS = 2 * WEBHOOK_TOLERANCE_SECONDS


class WebhookVerifier(Protocol):
    """Port: verify that a webhook body really came from the provider.

    The bundled implementation checks an HMAC-SHA256 over ``"<unix-timestamp>." + raw body``
    keyed with the per-workspace signing secret, and rejects timestamps more than five minutes
    from the server clock. Provider-specific schemes (SNS certificates, Mailgun, ...) implement
    this protocol and are selected by deployment configuration.
    """

    def verify(
        self,
        secret: str,
        body: bytes,
        signature: str | None,
        timestamp: str | None,
        now: float | None = None,
    ) -> bool: ...


class HmacSha256Verifier:
    def verify(
        self,
        secret: str,
        body: bytes,
        signature: str | None,
        timestamp: str | None,
        now: float | None = None,
    ) -> bool:
        if not signature or not signature.startswith("sha256="):
            return False
        if (
            not timestamp
            or not timestamp.isascii()
            or not timestamp.isdigit()
            or len(timestamp) > 12
        ):
            return False
        current = time.time() if now is None else now
        if abs(current - int(timestamp)) > WEBHOOK_TOLERANCE_SECONDS:
            return False
        signed = timestamp.encode() + b"." + body
        expected = hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest()
        return hmac.compare_digest(expected, signature[len("sha256=") :].strip().lower())


async def _claim_webhook_delivery(
    settings: Settings, webhook_digest: str, signature: str, store: Any = None
) -> bool:
    """Record a verified delivery once; False means it is a replay. Fails closed (503)."""
    replay_digest = hashlib.sha256(signature.encode()).hexdigest()
    key = platform_key("email-webhook-replay", f"{webhook_digest[:32]}-{replay_digest[:32]}")
    try:
        stored = await (store or get_cache()).set(key, "1", ex=WEBHOOK_REPLAY_TTL_SECONDS, nx=True)
    except Exception as exc:
        raise EmailError("webhook_replay_store_unavailable", 503) from exc
    return bool(stored)


async def ingest_webhook(
    session: AsyncSession,
    settings: Settings,
    webhook_token: str,
    body: bytes,
    signature: str | None,
    timestamp: str | None = None,
    verifier: WebhookVerifier | None = None,
    replay_store: Any = None,
) -> dict[str, int]:
    """Verify, then record delivery/bounce/complaint events. Failures are uniform 404/401."""
    keys = email_keys(settings)
    async with runtime_role(session):
        row = (
            await session.execute(
                text("SELECT * FROM resolve_email_webhook(:h)"), {"h": token_digest(webhook_token)}
            )
        ).one_or_none()
    if row is None or not row.webhook_secret_sealed:
        raise not_found()
    t, w = row.tenant_id, row.workspace_id
    secret = keys.unseal(row.webhook_secret_sealed, seal_aad(t, w, "webhook_secret"))
    if not (verifier or HmacSha256Verifier()).verify(secret, body, signature, timestamp):
        raise EmailError("invalid_signature", 401)
    # Only a delivery with a valid signature can claim a replay slot (no cache-fill by guessing).
    if not await _claim_webhook_delivery(
        settings, token_digest(webhook_token), signature or "", replay_store
    ):
        raise EmailError("replayed_delivery", 409)
    try:
        batch = schemas.WebhookBatch.model_validate_json(body)
    except ValidationError as exc:
        raise EmailError("invalid_payload", 422) from exc
    recorded = 0
    async with tx(session, t, w):
        tracking = (
            await session.execute(
                text(
                    "SELECT tracking_enabled FROM email_settings WHERE tenant_id = :t AND workspace_id = :w"
                ),
                {"t": t, "w": w},
            )
        ).scalar_one_or_none()
        for event in batch.events:
            if event.type in ("open", "click") and not tracking:
                continue
            message = (
                await session.execute(
                    text(
                        "SELECT m.id, m.contact_id, ct.email_hash FROM email_messages m "
                        "JOIN contacts ct ON ct.id = m.contact_id AND ct.tenant_id = m.tenant_id "
                        "WHERE m.tenant_id = :t AND m.workspace_id = :w "
                        "AND m.provider_message_id = :p"
                    ),
                    {"t": t, "w": w, "p": event.provider_message_id},
                )
            ).one_or_none()
            if message is None:
                continue
            inserted = await session.execute(
                text(
                    "INSERT INTO email_events (id, tenant_id, workspace_id, message_id, type, "
                    "occurred_at) VALUES (:id, :t, :w, :m, :type, :at) ON CONFLICT DO NOTHING"
                ),
                {
                    "id": uuid4(),
                    "t": t,
                    "w": w,
                    "m": message.id,
                    "type": event.type,
                    "at": event.occurred_at or datetime.now(UTC),
                },
            )
            recorded += inserted.rowcount
            if event.type in ("bounce", "complaint"):
                await suppress_contact(
                    session, t, w, message.contact_id, message.email_hash,
                    "bounced" if event.type == "bounce" else "complained",
                    {"source": "provider_webhook"},
                )  # fmt: skip
    return {"recorded": recorded}
