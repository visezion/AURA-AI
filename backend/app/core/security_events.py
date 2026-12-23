"""Platform-scoped security event log and first-login platform user provisioning.

Security events are not tenant-owned. The runtime role may only INSERT them. Events never
contain tokens, cookies, authorization codes, raw IP addresses or full subject identifiers.
"""

import hashlib
import ipaddress
import logging
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.authentication import IdentityPrincipal
from app.core.tenancy import RUNTIME_DATABASE_ROLE

logger = logging.getLogger("aura.security_events")

EventType = Literal[
    "sign_in_succeeded", "sign_in_failed", "sign_out", "session_revoked", "session_expired"
]

_SAFE_CORRELATION = re.compile(r"^[A-Za-z0-9._-]{8,64}$")
_USER_AGENT_LIMIT = 200


@dataclass(frozen=True)
class RequestContext:
    ip_prefix: str | None
    user_agent: str | None
    correlation_id: str


def subject_hash(issuer: str, subject: str) -> str:
    return hashlib.sha256(f"{issuer}\x1f{subject}".encode()).hexdigest()


def truncate_ip(raw: str | None) -> str | None:
    """Keep only a network prefix (/24 for IPv4, /48 for IPv6); never the full address."""
    if not raw:
        return None
    try:
        address = ipaddress.ip_address(raw)
    except ValueError:
        return None
    prefix = 24 if address.version == 4 else 48
    return str(ipaddress.ip_network(f"{address}/{prefix}", strict=False))


def clean_user_agent(raw: str | None) -> str | None:
    if not raw:
        return None
    printable = "".join(ch for ch in raw if ch.isprintable())
    return printable[:_USER_AGENT_LIMIT] or None


def correlation_id_from(raw: str | None) -> str:
    if raw and _SAFE_CORRELATION.fullmatch(raw):
        return raw
    return uuid.uuid4().hex


def build_request_context(
    client_host: str | None, user_agent: str | None, request_id: str | None
) -> RequestContext:
    return RequestContext(
        ip_prefix=truncate_ip(client_host),
        user_agent=clean_user_agent(user_agent),
        correlation_id=correlation_id_from(request_id),
    )


_INSERT_EVENT = text(
    "INSERT INTO security_events (id, event_type, outcome, reason, issuer, subject_hash, "
    "user_id, ip_prefix, user_agent, correlation_id) VALUES (:id, :event_type, :outcome, "
    ":reason, :issuer, :subject_hash, :user_id, :ip_prefix, :user_agent, :correlation_id)"
)


async def _insert_event(
    session: AsyncSession,
    event_type: EventType,
    outcome: Literal["success", "failure"],
    context: RequestContext,
    *,
    reason: str | None = None,
    identity: IdentityPrincipal | None = None,
    user_id: UUID | None = None,
) -> None:
    await session.execute(
        _INSERT_EVENT,
        {
            "id": uuid.uuid4(),
            "event_type": event_type,
            "outcome": outcome,
            "reason": reason[:80] if reason else None,
            "issuer": identity.issuer[:500] if identity else None,
            "subject_hash": subject_hash(identity.issuer, identity.subject) if identity else None,
            "user_id": user_id,
            "ip_prefix": context.ip_prefix,
            "user_agent": context.user_agent,
            "correlation_id": context.correlation_id,
        },
    )


class SecurityEventRecorder:
    """Writes events using short platform-scoped transactions under the runtime role."""

    def __init__(self, session_factory: Callable[[], AsyncSession] | async_sessionmaker) -> None:
        self._session_factory = session_factory

    async def provision_and_record_sign_in(
        self, identity: IdentityPrincipal, context: RequestContext
    ) -> UUID:
        """Upsert the platform user and record the sign-in in one transaction (fail closed)."""
        async with self._session_factory() as session, session.begin():
            await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
            user_id = (
                await session.execute(
                    text("SELECT provision_platform_user(:issuer, :subject, :email, :name)"),
                    {
                        "issuer": identity.issuer,
                        "subject": identity.subject,
                        "email": identity.email if identity.email_verified else None,
                        "name": identity.display_name,
                    },
                )
            ).scalar_one()
            await _insert_event(
                session, "sign_in_succeeded", "success", context, identity=identity, user_id=user_id
            )
        return user_id

    async def record(
        self,
        event_type: EventType,
        outcome: Literal["success", "failure"],
        context: RequestContext,
        *,
        reason: str | None = None,
        identity: IdentityPrincipal | None = None,
    ) -> None:
        """Best-effort audit write; a failure is logged without sensitive data and not raised."""
        try:
            async with self._session_factory() as session, session.begin():
                await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
                await _insert_event(
                    session, event_type, outcome, context, reason=reason, identity=identity
                )
        except Exception:
            logger.error(
                "security event not recorded",
                extra={"event_type": event_type, "correlation_id": context.correlation_id},
            )
