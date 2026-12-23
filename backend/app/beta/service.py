"""Private beta waitlist (platform-level; docs/BETA.md).

Applicants are not tenant members, so ``beta_requests`` is platform data reachable only through
SECURITY DEFINER functions (migration 20261231_0026). The public flow is uniform: every accepted
or ignored submission returns the same response, so callers cannot enumerate applicants.
"""

import hashlib
import logging
import secrets
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from email.utils import formatdate, make_msgid
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.admin.service import AdminContext, _call
from app.core.cache import get_cache
from app.core.config import Settings
from app.core.lifecycle import runtime_transaction
from app.core.ratelimit import consume
from app.email.errors import EmailError
from app.email.security import digest, ip_prefix, normalize_email
from app.email.transport import EmailTransport, SmtpConfig, SmtpTransport, TransportError

logger = logging.getLogger("aura.beta")

CONSENT_TEXTS = {
    "beta-2026-12-v1": (
        "I agree that AURA AI may store the details I enter here and email me about my private "
        "beta request (a confirmation message and a decision). My details are used only to run "
        "the beta program, and I can ask for them to be deleted at any time."
    )
}
CURRENT_CONSENT_VERSION = "beta-2026-12-v1"
CONFIRM_TTL = timedelta(hours=48)


@dataclass(frozen=True)
class PendingMail:
    request_id: UUID
    email: str
    name: str
    confirm_token: str
    erase_token: str


def sender_configured(settings: Settings) -> bool:
    return bool(settings.platform_mail_host and settings.platform_mail_from)


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def allowed_origins(settings: Settings) -> set[str]:
    allowed = {origin.rstrip("/") for origin in settings.cors_origins}
    if settings.public_base_url:
        parts = urlsplit(settings.public_base_url)
        if parts.scheme and parts.netloc:
            allowed.add(f"{parts.scheme}://{parts.netloc}")
    return allowed


async def throttle(settings: Settings, subject: str) -> None:
    decision = await consume(get_cache(), settings, subject, "beta", "POST")
    if not decision.allowed:
        raise EmailError("rate_limited", 503 if decision.degraded else 429)


def consent_view() -> dict[str, str]:
    return {"version": CURRENT_CONSENT_VERSION, "text": CONSENT_TEXTS[CURRENT_CONSENT_VERSION]}


async def submit(
    session: AsyncSession,
    settings: Settings,
    body: Any,
    *,
    origin: str | None,
    client_ip: str | None,
    user_agent: str | None,
) -> PendingMail | None:
    """Record a request. Honeypot hits, duplicates and unconfirmed resends all look identical."""
    if origin is not None and origin.rstrip("/") not in allowed_origins(settings):
        raise EmailError("origin_denied", 403)
    if body.hp:  # bots fill every field; drop silently with the normal response
        return None
    consent_text = CONSENT_TEXTS.get(body.consent_text_version)
    if consent_text is None:
        raise EmailError("consent_version_unknown", 422)
    if body.consent is not True:
        raise EmailError("consent_required", 422)
    email = normalize_email(body.email)
    if email is None:
        raise EmailError("invalid_email", 422)
    confirm_token = secrets.token_urlsafe(32)
    erase_token = secrets.token_urlsafe(32)
    async with runtime_transaction(session):
        row = (
            await session.execute(
                text(
                    "SELECT id, created FROM beta_submit(:name, :email, :company, :website, "
                    ":interest, :cv, :csha, :ip, :ua, :ch, :eh, :exp)"
                ),
                {
                    "name": body.name,
                    "email": email,
                    "company": body.company,
                    "website": body.website,
                    "interest": body.interest,
                    "cv": body.consent_text_version,
                    "csha": digest(consent_text),
                    "ip": ip_prefix(client_ip),
                    "ua": digest(user_agent),
                    "ch": token_hash(confirm_token),
                    "eh": token_hash(erase_token),
                    "exp": datetime.now(UTC) + CONFIRM_TTL,
                },
            )
        ).one()
    if not row.created:
        return None
    return PendingMail(row.id, email, body.name, confirm_token, erase_token)


def _transport(settings: Settings) -> EmailTransport:
    return SmtpTransport(
        SmtpConfig(
            settings.platform_mail_host or "",
            settings.platform_mail_port,
            settings.platform_mail_security,
            settings.platform_mail_username,
            settings.platform_mail_password.get_secret_value()
            if settings.platform_mail_password
            else None,
            allow_private=settings.ai_private_hosts_allowed,
        )
    )


def build_confirmation(settings: Settings, mail: PendingMail) -> EmailMessage:
    base = (settings.public_base_url or "").rstrip("/")
    confirm = f"{base}/api/v1/public/beta/confirm?token={mail.confirm_token}"
    erase = f"{base}/api/v1/public/beta/erase?token={mail.erase_token}"
    message = EmailMessage()
    message["From"] = settings.platform_mail_from or ""
    message["To"] = mail.email
    message["Subject"] = "Confirm your AURA AI private beta request"
    message["Date"] = formatdate(localtime=False)
    message["Message-ID"] = make_msgid(domain="aura.invalid")
    message.set_content(
        f"Hello {mail.name},\n\n"
        "Thanks for asking to join the AURA AI private beta. Please confirm your email "
        f"address:\n\n{confirm}\n\nThe link is valid for 48 hours. If you did not make this "
        f"request you can ignore this message, or delete your request now:\n\n{erase}\n"
    )
    return message


async def send_confirmation(
    session: AsyncSession,
    settings: Settings,
    mail: PendingMail,
    transport: EmailTransport | None = None,
) -> bool:
    """Best effort; the request stays ``unconfirmed`` if mail cannot be delivered."""
    if not sender_configured(settings):
        return False
    try:
        await (transport or _transport(settings)).send(build_confirmation(settings, mail))
    except TransportError as exc:
        logger.warning("beta confirmation not sent: %s", exc.code)
        return False
    async with runtime_transaction(session):
        await session.execute(text("SELECT beta_mark_sent(:id)"), {"id": mail.request_id})
    return True


async def confirm(session: AsyncSession, token: str) -> str:
    async with runtime_transaction(session):
        return str(
            (
                await session.execute(text("SELECT beta_confirm(:h)"), {"h": token_hash(token)})
            ).scalar_one()
        )


async def erase_by_token(session: AsyncSession, token: str) -> bool:
    async with runtime_transaction(session):
        return bool(
            (
                await session.execute(text("SELECT beta_erase(:h)"), {"h": token_hash(token)})
            ).scalar_one()
        )


# --- platform admin ------------------------------------------------------------------------


async def list_requests(
    session: AsyncSession, admin: AdminContext, status: str | None, limit: int, offset: int
) -> list[Any]:
    return await _call(
        session,
        "SELECT * FROM admin_list_beta_requests(:a, :s, :l, :o)",
        {"a": admin.user_id, "s": status, "l": limit, "o": offset},
    )


async def get_request(
    session: AsyncSession, admin: AdminContext, request_id: UUID, key: str
) -> Any | None:
    rows = await _call(
        session,
        "SELECT * FROM admin_get_beta_request(:a, :i, :k)",
        {"a": admin.user_id, "i": request_id, "k": key},
    )
    return rows[0] if rows else None


async def review_request(
    session: AsyncSession,
    admin: AdminContext,
    request_id: UUID,
    decision: str,
    note: str,
    key: str,
) -> bool:
    rows = await _call(
        session,
        "SELECT admin_review_beta_request(:a, :i, :d, :n, :k) AS applied",
        {"a": admin.user_id, "i": request_id, "d": decision, "n": note, "k": key},
    )
    return bool(rows[0].applied)


async def delete_request(
    session: AsyncSession, admin: AdminContext, request_id: UUID, reason: str, key: str
) -> bool:
    rows = await _call(
        session,
        "SELECT admin_delete_beta_request(:a, :i, :r, :k) AS applied",
        {"a": admin.user_id, "i": request_id, "r": reason, "k": key},
    )
    return bool(rows[0].applied)
