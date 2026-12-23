# ruff: noqa: E501, S608 - SQL fragments below are module constants or whitelisted identifiers
"""Workspace email administration: settings, lists, signup forms, contacts and imports."""

import csv
import io
import ipaddress
import json
import secrets
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission
from app.core.config import Settings
from app.core.jobs import Publisher, enqueue_job
from app.email import schemas
from app.email.compose import build_message
from app.email.db import (
    audit,
    authorize,
    idem_insert,
    load_delivery,
    make_transport,
    row_dict,
    tx,
)
from app.email.errors import EmailError, not_found
from app.email.security import (
    email_keys,
    mask_email,
    normalize_email,
    seal_aad,
    token_digest,
)
from app.email.transport import TransportError
from app.models import MembershipRole

READ, WRITE, MANAGE = (
    Permission.WORKSPACE_READ,
    Permission.WORKSPACE_WRITE,
    Permission.EMAIL_MANAGE,
)
IMPORT_ATTESTATION_VERSION = "import-attestation-v1"


def _validate_origin_list(origins: list[str]) -> list[str]:
    cleaned = []
    for origin in origins:
        value = origin.strip().rstrip("/")
        if not (value.startswith("https://") or value.startswith("http://localhost")):
            raise EmailError("invalid_origin", 422)
        if any(ch in value for ch in " \r\n\"'<>") or value.count("/") != 2:
            raise EmailError("invalid_origin", 422)
        cleaned.append(value)
    return cleaned


def _validate_smtp_host(host: str, settings: Settings) -> str:
    """Reject loopback/private literals unless the deployment allows private hosts."""
    candidate = host.strip().lower()
    if not candidate or any(ch in candidate for ch in " /\\@:#?\r\n"):
        raise EmailError("invalid_smtp_host", 422)
    private_allowed = settings.ai_private_hosts_allowed
    if candidate == "localhost" and not private_allowed:
        raise EmailError("smtp_host_not_allowed", 422)
    try:
        ip = ipaddress.ip_address(candidate)
    except ValueError:
        return candidate
    if (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved) and (
        not private_allowed
    ):
        raise EmailError("smtp_host_not_allowed", 422)
    return candidate


def view_email(email: str | None, role: MembershipRole) -> str | None:
    return mask_email(email) if role is MembershipRole.VIEWER else email


# ------------------------------------------------------------------------------- settings
def _settings_view(row: Any) -> dict[str, Any]:
    if row is None:
        return {"configured": False, "tracking_enabled": False, "webhook_configured": False}
    configured = bool(row.sender_name and row.sender_email and row.postal_address and row.smtp_host)
    return {
        "configured": configured,
        "sender_name": row.sender_name,
        "sender_email": row.sender_email,
        "reply_to": row.reply_to,
        "postal_address": row.postal_address,
        "smtp": {
            "host": row.smtp_host,
            "port": row.smtp_port,
            "security": row.smtp_security,
            "username": row.smtp_username,
            "password_configured": bool(row.smtp_password_sealed),
        },
        "tracking_enabled": row.tracking_enabled,
        "webhook_configured": bool(row.webhook_token_hash),
        "version": row.version,
    }


_SETTINGS_SELECT = (
    "SELECT sender_name, sender_email, reply_to, postal_address, smtp_host, smtp_port, "
    "smtp_security, smtp_username, smtp_password_sealed, tracking_enabled, "
    "webhook_token_hash, version FROM email_settings WHERE tenant_id = :t AND workspace_id = :w"
)


async def get_email_settings(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID
) -> dict[str, Any]:
    await authorize(session, identity, t, w, MANAGE)
    async with tx(session, t, w):
        row = (await session.execute(text(_SETTINGS_SELECT), {"t": t, "w": w})).one_or_none()
    return _settings_view(row)


async def put_email_settings(
    session: AsyncSession,
    settings: Settings,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    body: schemas.EmailSettingsUpdate,
    idempotency_key: str,
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, MANAGE)
    keys = email_keys(settings)
    sender_email = normalize_email(body.sender_email)
    reply_to = normalize_email(body.reply_to) if body.reply_to else None
    if sender_email is None or (body.reply_to and reply_to is None):
        raise EmailError("invalid_email", 422)
    if body.smtp.security == "none" and settings.environment == "production":
        raise EmailError("smtp_tls_required", 422)
    host = _validate_smtp_host(body.smtp.host, settings)
    sealed = (
        keys.seal(body.smtp.password, seal_aad(t, w, "smtp_password"))
        if body.smtp.password
        else None
    )
    async with tx(session, t, w):
        row = (
            await session.execute(
                text(
                    "INSERT INTO email_settings (id, tenant_id, workspace_id, sender_name, "
                    "sender_email, reply_to, postal_address, smtp_host, smtp_port, "
                    "smtp_security, smtp_username, smtp_password_sealed, tracking_enabled, "
                    "updated_by) VALUES (:id, :t, :w, :sender_name, :sender_email, :reply_to, "
                    ":postal_address, :host, :port, :security, :username, :sealed, :tracking, "
                    ":user) ON CONFLICT (tenant_id, workspace_id) DO UPDATE SET "
                    "sender_name = EXCLUDED.sender_name, sender_email = EXCLUDED.sender_email, "
                    "reply_to = EXCLUDED.reply_to, postal_address = EXCLUDED.postal_address, "
                    "smtp_host = EXCLUDED.smtp_host, smtp_port = EXCLUDED.smtp_port, "
                    "smtp_security = EXCLUDED.smtp_security, "
                    "smtp_username = EXCLUDED.smtp_username, "
                    "smtp_password_sealed = COALESCE(EXCLUDED.smtp_password_sealed, "
                    "email_settings.smtp_password_sealed), "
                    "tracking_enabled = EXCLUDED.tracking_enabled, "
                    "updated_by = EXCLUDED.updated_by, version = email_settings.version + 1, "
                    "updated_at = now() RETURNING id"
                ),
                {
                    "id": uuid4(),
                    "t": t,
                    "w": w,
                    "sender_name": body.sender_name,
                    "sender_email": sender_email,
                    "reply_to": reply_to,
                    "postal_address": body.postal_address,
                    "host": host,
                    "port": body.smtp.port,
                    "security": body.smtp.security,
                    "username": body.smtp.username,
                    "sealed": sealed,
                    "tracking": body.tracking_enabled,
                    "user": ctx.user_id,
                },
            )
        ).one()
        await audit(
            session, ctx, "email.settings.updated", "email_settings", row.id, idempotency_key
        )
        view = (await session.execute(text(_SETTINGS_SELECT), {"t": t, "w": w})).one()
    return _settings_view(view)


async def send_test_email(
    session: AsyncSession,
    settings: Settings,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    body: schemas.TestSend,
    idempotency_key: str,
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, MANAGE)
    recipient = normalize_email(body.to_email)
    if recipient is None:
        raise EmailError("invalid_email", 422)
    delivery = await load_delivery(session, t, w, email_keys(settings))
    message = build_message(
        sender=delivery.sender,
        to_email=recipient,
        subject="AURA AI test email",
        preheader=None,
        body_text="This is a test message confirming your SMTP settings work.",
        unsubscribe_url=None,
    )
    try:
        await make_transport(delivery.smtp).send(message)
    except TransportError as exc:
        raise EmailError(f"test_send_failed_{exc.code}"[:60], 502) from exc
    async with tx(session, t, w):
        await audit(session, ctx, "email.settings.test_sent", "email_settings", w, idempotency_key)
    return {"status": "sent"}


async def rotate_webhook(
    session: AsyncSession,
    settings: Settings,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    idempotency_key: str,
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, MANAGE)
    keys = email_keys(settings)
    token = "wh_" + secrets.token_urlsafe(32)
    secret = secrets.token_urlsafe(32)
    async with tx(session, t, w):
        row = (
            await session.execute(
                text(
                    "INSERT INTO email_settings (id, tenant_id, workspace_id, "
                    "webhook_token_hash, webhook_secret_sealed, updated_by) VALUES (:id, :t, :w, "
                    ":h, :s, :u) ON CONFLICT (tenant_id, workspace_id) DO UPDATE SET "
                    "webhook_token_hash = EXCLUDED.webhook_token_hash, "
                    "webhook_secret_sealed = EXCLUDED.webhook_secret_sealed, updated_at = now() "
                    "RETURNING id"
                ),
                {
                    "id": uuid4(),
                    "t": t,
                    "w": w,
                    "h": token_digest(token),
                    "s": keys.seal(secret, seal_aad(t, w, "webhook_secret")),
                    "u": ctx.user_id,
                },
            )
        ).one()
        await audit(
            session, ctx, "email.webhook.rotated", "email_settings", row.id, idempotency_key
        )
    return {
        "webhook_path": f"/api/v1/public/email/events/{token}",
        "signing_secret": secret,
        "signature_header": (
            "X-Aura-Signature: sha256=<hex HMAC-SHA256 of '<X-Aura-Timestamp>.' + raw body>; "
            "X-Aura-Timestamp: <unix seconds, within 5 minutes of server time>"
        ),
    }


# --------------------------------------------------------------------------------- lists
_LIST_SELECT = (
    "SELECT l.id, l.name, l.description, l.purpose, l.created_at, "
    "(SELECT count(*) FROM email_list_members m WHERE m.list_id = l.id) AS member_count "
    "FROM email_lists l WHERE l.tenant_id = :t AND l.workspace_id = :w"
)


async def create_list(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    body: schemas.ListCreate,
    key: str,
) -> tuple[dict[str, Any], bool]:
    ctx = await authorize(session, identity, t, w, WRITE)
    async with tx(session, t, w):
        list_id, created = await idem_insert(
            session,
            "email_lists",
            {
                "tenant_id": t,
                "workspace_id": w,
                "name": body.name,
                "description": body.description,
                "purpose": body.purpose,
                "idempotency_key": key,
            },
        )
        if created:
            await audit(session, ctx, "email.list.created", "email_list", list_id, key)
        row = (
            await session.execute(
                text(_LIST_SELECT + " AND l.id = :id"), {"t": t, "w": w, "id": list_id}
            )
        ).one()
    return row_dict(row), created


async def list_lists(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID
) -> list[dict[str, Any]]:
    await authorize(session, identity, t, w, READ)
    async with tx(session, t, w):
        rows = (
            await session.execute(
                text(_LIST_SELECT + " ORDER BY l.created_at, l.id"), {"t": t, "w": w}
            )
        ).all()
    return [row_dict(r) for r in rows]


async def get_list(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID, list_id: UUID
) -> dict[str, Any]:
    await authorize(session, identity, t, w, READ)
    async with tx(session, t, w):
        row = (
            await session.execute(
                text(_LIST_SELECT + " AND l.id = :id"), {"t": t, "w": w, "id": list_id}
            )
        ).one_or_none()
    if row is None:
        raise not_found()
    return row_dict(row)


async def update_list(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    list_id: UUID,
    body: schemas.ListUpdate,
    key: str,
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, WRITE)
    changes = body.model_dump(exclude_unset=True)
    if not changes or changes.get("name", "x") is None:
        raise EmailError("no_changes", 422)
    assignments = ", ".join(f"{column} = :{column}" for column in changes)
    async with tx(session, t, w):
        updated = (
            await session.execute(
                text(
                    f"UPDATE email_lists SET {assignments}, updated_at = now() "
                    "WHERE id = :id AND tenant_id = :t AND workspace_id = :w RETURNING id"
                ),
                {**changes, "id": list_id, "t": t, "w": w},
            )
        ).one_or_none()
        if updated is None:
            raise not_found()
        await audit(session, ctx, "email.list.updated", "email_list", list_id, key)
        row = (
            await session.execute(
                text(_LIST_SELECT + " AND l.id = :id"), {"t": t, "w": w, "id": list_id}
            )
        ).one()
    return row_dict(row)


async def delete_list(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    list_id: UUID,
    key: str,
) -> None:
    ctx = await authorize(session, identity, t, w, WRITE)
    async with tx(session, t, w):
        deleted = (
            await session.execute(
                text(
                    "DELETE FROM email_lists WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w RETURNING id"
                ),
                {"id": list_id, "t": t, "w": w},
            )
        ).one_or_none()
        if deleted is None:
            raise not_found()
        await audit(session, ctx, "email.list.deleted", "email_list", list_id, key)


async def change_members(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    list_id: UUID,
    body: schemas.MemberChange,
    key: str,
    *,
    add: bool,
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, WRITE)
    async with tx(session, t, w):
        exists = (
            await session.execute(
                text(
                    "SELECT 1 FROM email_lists WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                ),
                {"id": list_id, "t": t, "w": w},
            )
        ).first()
        if exists is None:
            raise not_found()
        params = {"t": t, "w": w, "l": list_id, "ids": list(body.contact_ids)}
        if add:
            result = await session.execute(
                text(
                    "INSERT INTO email_list_members (tenant_id, workspace_id, list_id, contact_id) "
                    "SELECT c.tenant_id, c.workspace_id, :l, c.id FROM contacts c "
                    "WHERE c.tenant_id = :t AND c.workspace_id = :w AND c.id = ANY(:ids) "
                    "ON CONFLICT DO NOTHING"
                ),
                params,
            )
        else:
            result = await session.execute(
                text(
                    "DELETE FROM email_list_members WHERE tenant_id = :t AND workspace_id = :w "
                    "AND list_id = :l AND contact_id = ANY(:ids)"
                ),
                params,
            )
        await audit(
            session, ctx, "email.list.members_added" if add else "email.list.members_removed",
            "email_list", list_id, key,
        )  # fmt: skip
    return {"changed": result.rowcount}


# --------------------------------------------------------------------------------- forms
_FORM_SELECT = (
    "SELECT id, name, token_prefix, list_id, product_id, purpose, consent_texts, "
    "current_consent_version, allowed_origins, status, created_at FROM signup_forms "
    "WHERE tenant_id = :t AND workspace_id = :w"
)


def _new_form_token() -> str:
    return "fm_" + secrets.token_urlsafe(32)


def _form_view(row: Any, token: str | None = None) -> dict[str, Any]:
    data = row_dict(row)
    data["subscribe_path"] = f"/api/v1/public/forms/{token}/subscribe" if token else None
    if token:
        data["token"] = token
    return data


async def _require_list_and_product(
    session: AsyncSession, t: UUID, w: UUID, list_id: UUID, product_id: UUID | None
) -> None:
    found = (
        await session.execute(
            text(
                "SELECT 1 FROM email_lists WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
            ),
            {"id": list_id, "t": t, "w": w},
        )
    ).first()
    if found is None:
        raise EmailError("list_not_found", 404)
    if product_id is not None:
        product = (
            await session.execute(
                text(
                    "SELECT 1 FROM products WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w AND status = 'active'"
                ),
                {"id": product_id, "t": t, "w": w},
            )
        ).first()
        if product is None:
            raise EmailError("product_not_found", 404)


async def create_form(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    body: schemas.FormCreate,
    key: str,
) -> tuple[dict[str, Any], bool]:
    ctx = await authorize(session, identity, t, w, MANAGE)
    if body.current_consent_version not in body.consent_texts:
        raise EmailError("consent_version_unknown", 422)
    origins = _validate_origin_list(body.allowed_origins)
    token = _new_form_token()
    async with tx(session, t, w):
        await _require_list_and_product(session, t, w, body.list_id, body.product_id)
        form_id, created = await idem_insert(
            session,
            "signup_forms",
            {
                "tenant_id": t,
                "workspace_id": w,
                "name": body.name,
                "token_hash": token_digest(token),
                "token_prefix": token[:8],
                "list_id": body.list_id,
                "product_id": body.product_id,
                "purpose": body.purpose,
                "consent_texts": body.consent_texts,
                "current_consent_version": body.current_consent_version,
                "allowed_origins": origins,
                "idempotency_key": key,
            },
            json_columns=frozenset({"consent_texts", "allowed_origins"}),
        )
        if created:
            await audit(session, ctx, "email.form.created", "signup_form", form_id, key)
        row = (
            await session.execute(
                text(_FORM_SELECT + " AND id = :id"), {"t": t, "w": w, "id": form_id}
            )
        ).one()
    # The raw token is only ever returned by the request that created it.
    return _form_view(row, token if created else None), created


async def list_forms(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID
) -> list[dict[str, Any]]:
    await authorize(session, identity, t, w, MANAGE)
    async with tx(session, t, w):
        rows = (
            await session.execute(text(_FORM_SELECT + " ORDER BY created_at, id"), {"t": t, "w": w})
        ).all()
    return [_form_view(r) for r in rows]


async def get_form(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID, form_id: UUID
) -> dict[str, Any]:
    await authorize(session, identity, t, w, MANAGE)
    async with tx(session, t, w):
        row = (
            await session.execute(
                text(_FORM_SELECT + " AND id = :id"), {"t": t, "w": w, "id": form_id}
            )
        ).one_or_none()
    if row is None:
        raise not_found()
    return _form_view(row)


async def update_form(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    form_id: UUID,
    body: schemas.FormUpdate,
    key: str,
    *,
    rotate_token: bool = False,
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, MANAGE)
    changes = body.model_dump(exclude_unset=True)
    if any(changes.get(name, "x") is None for name in ("name", "status")):
        raise EmailError("invalid_change", 422)
    sets: list[str] = []
    params: dict[str, Any] = {"id": form_id, "t": t, "w": w}
    for column in ("name", "status", "current_consent_version"):
        if column in changes:
            sets.append(f"{column} = :{column}")
            params[column] = changes[column]
    if "allowed_origins" in changes:
        sets.append("allowed_origins = CAST(:allowed_origins AS jsonb)")
        params["allowed_origins"] = json.dumps(
            _validate_origin_list(changes["allowed_origins"] or [])
        )
    token: str | None = None
    if rotate_token:
        token = _new_form_token()
        sets += ["token_hash = :token_hash", "token_prefix = :token_prefix"]
        params.update(token_hash=token_digest(token), token_prefix=token[:8])
    async with tx(session, t, w):
        current = (
            await session.execute(
                text(
                    "SELECT consent_texts, current_consent_version FROM signup_forms WHERE id = :id AND tenant_id = :t AND workspace_id = :w FOR UPDATE"
                ),
                {"id": form_id, "t": t, "w": w},
            )
        ).one_or_none()
        if current is None:
            raise not_found()
        texts = dict(current.consent_texts)
        if changes.get("consent_texts"):
            # Versions are append-only: stored evidence refers to them by version id.
            for version, consent_text in changes["consent_texts"].items():
                if version in texts and texts[version] != consent_text:
                    raise EmailError("consent_version_immutable", 409)
                texts[version] = consent_text
            sets.append("consent_texts = CAST(:consent_texts AS jsonb)")
            params["consent_texts"] = json.dumps(texts)
        if (
            changes.get("current_consent_version", "")
            and changes["current_consent_version"] not in texts
        ):
            raise EmailError("consent_version_unknown", 422)
        if not sets:
            raise EmailError("no_changes", 422)
        await session.execute(
            text(
                f"UPDATE signup_forms SET {', '.join(sets)}, updated_at = now() WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
            ),
            params,
        )
        action = "email.form.token_rotated" if rotate_token else "email.form.updated"
        await audit(session, ctx, action, "signup_form", form_id, key)
        row = (
            await session.execute(
                text(_FORM_SELECT + " AND id = :id"), {"t": t, "w": w, "id": form_id}
            )
        ).one()
    return _form_view(row, token)


# ------------------------------------------------------------------------------- contacts
_CONSENT_SUBQUERY = (
    "(SELECT c.status FROM consents c WHERE c.tenant_id = ct.tenant_id AND c.contact_id = ct.id "
    "AND c.purpose = '{purpose}' ORDER BY c.seq DESC LIMIT 1)"
)


def _contact_view(row: Any, role: MembershipRole) -> dict[str, Any]:
    data = row_dict(row)
    data["email"] = view_email(data["email"], role)
    data.pop("email_hash", None)
    return data


async def list_contacts(
    session: AsyncSession,
    settings: Settings,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    *,
    q: str | None,
    status: str | None,
    list_id: UUID | None,
    limit: int,
    offset: int,
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, READ)
    where = ["ct.tenant_id = :t", "ct.workspace_id = :w"]
    params: dict[str, Any] = {"t": t, "w": w, "limit": limit, "offset": offset}
    if status:
        where.append("ct.status = :status")
        params["status"] = status
    if list_id:
        where.append(
            "EXISTS (SELECT 1 FROM email_list_members m WHERE m.contact_id = ct.id AND m.list_id = :list_id)"
        )
        params["list_id"] = list_id
    if q:
        term = q.strip()[:100]
        exact = normalize_email(term)
        clauses = ["ct.name ILIKE :like ESCAPE '\\'"]
        params["like"] = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        if exact:
            clauses.append("ct.email_hash = :exact_hash")
            params["exact_hash"] = email_keys(settings).email_hash(t, exact)
        where.append(f"({' OR '.join(clauses)})")
    clause = " AND ".join(where)
    async with tx(session, t, w):
        total = (
            await session.execute(text(f"SELECT count(*) FROM contacts ct WHERE {clause}"), params)
        ).scalar_one()
        rows = (
            await session.execute(
                text(
                    "SELECT ct.id, ct.email, ct.name, ct.source, ct.status, ct.created_at, "
                    f"{_CONSENT_SUBQUERY.format(purpose='newsletter')} AS newsletter_consent, "
                    f"{_CONSENT_SUBQUERY.format(purpose='product_updates')} AS product_updates_consent "
                    f"FROM contacts ct WHERE {clause} ORDER BY ct.created_at DESC, ct.id "
                    "LIMIT :limit OFFSET :offset"
                ),
                params,
            )
        ).all()
    return {
        "items": [_contact_view(r, ctx.role) for r in rows],
        "total": total,
        "limit": limit,
        "offset": offset,
    }


async def get_contact(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID, contact_id: UUID
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, READ)
    async with tx(session, t, w):
        row = (
            await session.execute(
                text(
                    "SELECT ct.id, ct.email, ct.name, ct.source, ct.status, ct.created_at "
                    "FROM contacts ct WHERE ct.id = :id AND ct.tenant_id = :t "
                    "AND ct.workspace_id = :w"
                ),
                {"id": contact_id, "t": t, "w": w},
            )
        ).one_or_none()
        if row is None:
            raise not_found()
        consents = (
            await session.execute(
                text(
                    "SELECT purpose, method, status, created_at FROM consents "
                    "WHERE contact_id = :id AND tenant_id = :t ORDER BY seq"
                ),
                {"id": contact_id, "t": t},
            )
        ).all()
        lists = (
            await session.execute(
                text(
                    "SELECT l.id, l.name FROM email_list_members m JOIN email_lists l "
                    "ON l.id = m.list_id AND l.tenant_id = m.tenant_id "
                    "WHERE m.contact_id = :id AND m.tenant_id = :t"
                ),
                {"id": contact_id, "t": t},
            )
        ).all()
    view = _contact_view(row, ctx.role)
    view["consents"] = [row_dict(c) for c in consents]
    view["lists"] = [row_dict(item) for item in lists]
    return view


async def export_contact(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID, contact_id: UUID
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, MANAGE)
    params = {"id": contact_id, "t": t, "w": w}
    async with tx(session, t, w):
        contact = (
            await session.execute(
                text(
                    "SELECT id, email, name, source, status, created_at FROM contacts "
                    "WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                ),
                params,
            )
        ).one_or_none()
        if contact is None:
            raise not_found()
        sections: dict[str, list[Any]] = {}
        for name, sql in {
            "consents": "SELECT purpose, method, status, evidence, created_at FROM consents "
            "WHERE contact_id = :id AND tenant_id = :t ORDER BY seq",
            "lists": "SELECT l.name, m.created_at AS added_at FROM email_list_members m "
            "JOIN email_lists l ON l.id = m.list_id AND l.tenant_id = m.tenant_id "
            "WHERE m.contact_id = :id AND m.tenant_id = :t",
            "messages": "SELECT campaign_id, status, skip_reason, sent_at FROM email_messages "
            "WHERE contact_id = :id AND tenant_id = :t ORDER BY created_at",
            "leads": "SELECT stage, score, score_explanation, notes, created_at FROM leads "
            "WHERE contact_id = :id AND tenant_id = :t",
        }.items():
            sections[name] = [row_dict(r) for r in (await session.execute(text(sql), params)).all()]
        await audit(
            session, ctx, "email.contact.exported", "contact", contact_id, f"export:{uuid4()}"
        )
    return {"contact": row_dict(contact), **sections}


async def erase_contact(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    contact_id: UUID,
    key: str,
) -> dict[str, Any]:
    """Delete all PII for a contact; the keyed hash survives as an immutable suppression."""
    ctx = await authorize(session, identity, t, w, MANAGE)
    async with tx(session, t, w):
        contact = (
            await session.execute(
                text(
                    "SELECT email_hash FROM contacts WHERE id = :id AND tenant_id = :t AND workspace_id = :w FOR UPDATE"
                ),
                {"id": contact_id, "t": t, "w": w},
            )
        ).one_or_none()
        if contact is None:
            raise not_found()
        await session.execute(
            text(
                "INSERT INTO suppressions (id, tenant_id, workspace_id, email_hash, reason) "
                "VALUES (:id, :t, :w, :h, 'manual') ON CONFLICT (tenant_id, email_hash) DO NOTHING"
            ),
            {"id": uuid4(), "t": t, "w": w, "h": contact.email_hash},
        )
        # Consents, memberships, tokens, messages, events and leads follow via FK cascade.
        await session.execute(
            text("DELETE FROM contacts WHERE id = :id AND tenant_id = :t AND workspace_id = :w"),
            {"id": contact_id, "t": t, "w": w},
        )
        await audit(session, ctx, "email.contact.erased", "contact", contact_id, key)
    return {"erased": True, "suppression_retained": True}


# -------------------------------------------------------------------------------- imports
def parse_csv(csv_text: str, max_rows: int) -> list[tuple[str, str | None]]:
    """Return (email, name) pairs; raises on a missing email column or too many rows."""
    reader = csv.DictReader(io.StringIO(csv_text.lstrip("﻿")))
    fields = {(name or "").strip().lower(): name for name in (reader.fieldnames or [])}
    if "email" not in fields:
        raise EmailError("csv_email_column_required", 422)
    name_field = fields.get("name")
    rows: list[tuple[str, str | None]] = []
    for record in reader:
        if len(rows) >= max_rows:
            raise EmailError("csv_too_many_rows", 413)
        raw_name = (record.get(name_field) or "").strip()[:200] if name_field else ""
        rows.append(((record.get(fields["email"]) or "").strip(), raw_name or None))
    return rows


async def upsert_contact(
    session: AsyncSession,
    t: UUID,
    w: UUID,
    email_hash: str,
    email: str,
    name: str | None,
    source: str,
) -> tuple[UUID, bool]:
    row = (
        await session.execute(
            text(
                "INSERT INTO contacts (id, tenant_id, workspace_id, email, email_hash, name, source) "
                "VALUES (:id, :t, :w, :email, :h, :name, :source) "
                "ON CONFLICT (tenant_id, workspace_id, email_hash) DO UPDATE SET "
                "name = COALESCE(contacts.name, EXCLUDED.name) "
                "RETURNING id, (xmax = 0) AS inserted"
            ),
            {
                "id": uuid4(),
                "t": t,
                "w": w,
                "email": email,
                "h": email_hash,
                "name": name,
                "source": source,
            },
        )
    ).one()
    return row.id, bool(row.inserted)


async def import_contacts(
    session: AsyncSession,
    settings: Settings,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    body: schemas.ImportCreate,
    key: str,
    *,
    publisher: Publisher | None = None,
) -> tuple[dict[str, Any], bool]:
    ctx = await authorize(session, identity, t, w, MANAGE)
    if not body.attested:
        raise EmailError("attestation_required", 422)
    keys = email_keys(settings)
    rows = parse_csv(body.csv_text, settings.email_import_max_rows)
    counts = {"total": len(rows), "imported": 0, "duplicates": 0, "invalid": 0, "suppressed": 0}
    evidence_base = {
        "import_attestation_version": IMPORT_ATTESTATION_VERSION,
        "attestation_text": body.attestation_text,
        "attested_by": str(ctx.user_id),
        "ip_prefix": None,
    }
    async with tx(session, t, w):
        await _require_list_and_product(session, t, w, body.list_id, None)
        import_id, created = await idem_insert(
            session,
            "email_imports",
            {
                "tenant_id": t,
                "workspace_id": w,
                "list_id": body.list_id,
                "attestation_text": body.attestation_text,
                "attested_by": ctx.user_id,
                "require_double_opt_in": body.require_double_opt_in,
                "idempotency_key": key,
            },
        )
        if created:
            seen: set[str] = set()
            for raw_email, name in rows:
                email = normalize_email(raw_email)
                if email is None:
                    counts["invalid"] += 1
                    continue
                email_hash = keys.email_hash(t, email)
                if email_hash in seen:
                    counts["duplicates"] += 1
                    continue
                seen.add(email_hash)
                blocked = (
                    await session.execute(
                        text("SELECT 1 FROM suppressions WHERE tenant_id = :t AND email_hash = :h"),
                        {"t": t, "h": email_hash},
                    )
                ).first()
                if blocked is not None:
                    counts["suppressed"] += 1
                    continue
                contact_id, inserted = await upsert_contact(
                    session, t, w, email_hash, email, name, "import_with_consent"
                )
                counts["imported" if inserted else "duplicates"] += 1
                await session.execute(
                    text(
                        "INSERT INTO email_list_members (tenant_id, workspace_id, list_id, contact_id) "
                        "VALUES (:t, :w, :l, :c) ON CONFLICT DO NOTHING"
                    ),
                    {"t": t, "w": w, "l": body.list_id, "c": contact_id},
                )
                latest = (
                    await session.execute(
                        text(
                            "SELECT status FROM consents WHERE tenant_id = :t AND contact_id = :c "
                            "AND purpose = :p ORDER BY seq DESC LIMIT 1"
                        ),
                        {"t": t, "c": contact_id, "p": body.purpose},
                    )
                ).one_or_none()
                if latest is not None and latest.status in ("granted", "pending"):
                    continue
                evidence = {**evidence_base, "import_id": str(import_id)}
                await session.execute(
                    text(
                        "INSERT INTO consents (id, tenant_id, workspace_id, contact_id, purpose, "
                        "method, status, evidence) VALUES (:id, :t, :w, :c, :p, :m, :s, "
                        "CAST(:e AS jsonb))"
                    ),
                    {
                        "id": uuid4(),
                        "t": t,
                        "w": w,
                        "c": contact_id,
                        "p": body.purpose,
                        "m": "double_opt_in" if body.require_double_opt_in else "imported_attested",
                        "s": "pending" if body.require_double_opt_in else "granted",
                        "e": json.dumps(evidence),
                    },
                )
            await session.execute(
                text(
                    "UPDATE email_imports SET total = :total, imported = :imported, "
                    "duplicates = :duplicates, invalid = :invalid, suppressed = :suppressed "
                    "WHERE id = :id AND tenant_id = :t"
                ),
                {**counts, "id": import_id, "t": t},
            )
            await audit(session, ctx, "email.import.created", "email_import", import_id, key)
    if created and body.require_double_opt_in and counts["imported"] + counts["duplicates"]:
        await enqueue_job(
            session, t, w, "email.send_confirmations", {"import_id": str(import_id)},
            f"email-import-confirm:{import_id}", actor_user_id=None, publisher=publisher,
        )  # fmt: skip
    return await get_import(session, identity, t, w, import_id), created


async def get_import(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID, import_id: UUID
) -> dict[str, Any]:
    await authorize(session, identity, t, w, MANAGE)
    async with tx(session, t, w):
        row = (
            await session.execute(
                text(
                    "SELECT id, list_id, require_double_opt_in, total, imported, duplicates, "
                    "invalid, suppressed, created_at FROM email_imports "
                    "WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                ),
                {"id": import_id, "t": t, "w": w},
            )
        ).one_or_none()
    if row is None:
        raise not_found()
    return row_dict(row)


async def list_imports(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID
) -> list[dict[str, Any]]:
    await authorize(session, identity, t, w, MANAGE)
    async with tx(session, t, w):
        rows = (
            await session.execute(
                text(
                    "SELECT id, list_id, require_double_opt_in, total, imported, duplicates, "
                    "invalid, suppressed, created_at FROM email_imports "
                    "WHERE tenant_id = :t AND workspace_id = :w ORDER BY created_at DESC LIMIT 100"
                ),
                {"t": t, "w": w},
            )
        ).all()
    return [row_dict(r) for r in rows]
