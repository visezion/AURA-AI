# ruff: noqa: E501, S608 - SQL fragments below are module constants or whitelisted identifiers
"""Shared persistence helpers for the email domain (raw SQL under tenant RLS)."""

import json
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationContext, Permission, authorize_membership
from app.core.config import Settings, get_settings
from app.core.tenancy import RUNTIME_DATABASE_ROLE, tenant_transaction
from app.email.compose import Sender
from app.email.errors import EmailError
from app.email.security import EmailKeys, seal_aad
from app.email.transport import EmailTransport, SmtpConfig, SmtpTransport

PURPOSES = ("newsletter", "product_updates")

# Latest consent row per (contact, purpose) decides; append-only history, highest seq wins.
CONSENT_GRANTED_SQL = (
    "EXISTS (SELECT 1 FROM consents c WHERE c.tenant_id = :tenant_id AND c.contact_id = {contact} "
    "AND c.purpose = :purpose AND c.status = 'granted' AND c.seq = (SELECT max(c2.seq) "
    "FROM consents c2 WHERE c2.tenant_id = c.tenant_id AND c2.contact_id = c.contact_id "
    "AND c2.purpose = c.purpose))"
)

TransportFactory = Callable[[SmtpConfig], EmailTransport]
_transport_factory: TransportFactory = SmtpTransport


def set_transport_factory(factory: TransportFactory | None) -> None:
    """Swap the outbound transport (tests, alternative providers)."""
    global _transport_factory
    _transport_factory = factory or SmtpTransport


def make_transport(config: SmtpConfig) -> EmailTransport:
    return _transport_factory(config)


@asynccontextmanager
async def tx(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID | None
) -> AsyncIterator[AsyncSession]:
    """Tenant transaction that turns constraint violations into a generic conflict error."""
    try:
        async with tenant_transaction(session, tenant_id, workspace_id):
            yield session
    except IntegrityError as exc:
        raise EmailError("conflict", 409) from exc


async def authorize(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    permission: Permission,
) -> AuthorizationContext:
    return await authorize_membership(session, identity, tenant_id, workspace_id, permission)


async def audit(
    session: AsyncSession,
    ctx: AuthorizationContext,
    action: str,
    resource_type: str,
    resource_id: UUID,
    idempotency_key: str,
) -> None:
    await write_audit_event(
        session,
        tenant_id=ctx.tenant_id,
        workspace_id=ctx.workspace_id,
        actor_user_id=ctx.user_id,
        action=action,
        resource_type=resource_type,
        resource_id=resource_id,
        idempotency_key=idempotency_key,
    )


def row_dict(row: Any) -> dict[str, Any]:
    return dict(row._mapping)


async def idem_insert(
    session: AsyncSession,
    table: str,
    values: dict[str, Any],
    *,
    json_columns: frozenset[str] = frozenset(),
) -> tuple[UUID, bool]:
    """Insert once per (tenant_id, idempotency_key). Returns (id, created)."""
    columns = ["id", *values]
    placeholders = [f"CAST(:{c} AS jsonb)" if c in json_columns else f":{c}" for c in columns]
    params = {c: (json.dumps(v) if c in json_columns else v) for c, v in values.items()}
    params["id"] = uuid4()
    row = (
        await session.execute(
            text(
                f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({', '.join(placeholders)}) "
                "ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING id"
            ),
            params,
        )
    ).one_or_none()
    if row is not None:
        return row.id, True
    existing = (
        await session.execute(
            text(
                f"SELECT id, workspace_id FROM {table} "
                "WHERE tenant_id = :tenant_id AND idempotency_key = :key"
            ),
            {"tenant_id": values["tenant_id"], "key": values["idempotency_key"]},
        )
    ).one()
    if existing.workspace_id != values["workspace_id"]:
        raise EmailError("idempotency_conflict", 409)
    return existing.id, False


@dataclass(frozen=True)
class Delivery:
    sender: Sender
    smtp: SmtpConfig
    tracking_enabled: bool


async def load_delivery(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, keys: EmailKeys
) -> Delivery:
    """Sender identity and SMTP connection; fails closed when anything is missing.

    Opens its own transaction: call it outside another tenant transaction.
    """
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    "SELECT sender_name, sender_email, reply_to, postal_address, smtp_host, "
                    "smtp_port, smtp_security, smtp_username, smtp_password_sealed, "
                    "tracking_enabled FROM email_settings "
                    "WHERE tenant_id = :t AND workspace_id = :w"
                ),
                {"t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
    if (
        row is None
        or not (row.sender_name and row.sender_email and row.postal_address)
        or not (row.smtp_host and row.smtp_port)
    ):
        raise EmailError("sender_not_configured", 409)
    password = None
    if row.smtp_password_sealed:
        password = keys.unseal(
            row.smtp_password_sealed, seal_aad(tenant_id, workspace_id, "smtp_password")
        )
    return Delivery(
        Sender(row.sender_name, row.sender_email, row.reply_to, row.postal_address),
        SmtpConfig(
            row.smtp_host,
            row.smtp_port,
            row.smtp_security,
            row.smtp_username,
            password,
            allow_private=get_settings().ai_private_hosts_allowed,
        ),
        row.tracking_enabled,
    )


@asynccontextmanager
async def runtime_role(session: AsyncSession) -> AsyncIterator[AsyncSession]:
    """Runtime role without tenant context; only for the SECURITY DEFINER token lookups."""
    async with session.begin():
        await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
        yield session


def public_url(settings: Settings, path: str, token: str) -> str:
    return f"{settings.public_base_url.rstrip('/')}/api/v1/public/{path}?token={token}"
