# ruff: noqa: E501, S608 - SQL fragments below are module constants or whitelisted identifiers
"""Lead management for contacts that have given consent (no scraped or purchased leads)."""

from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal
from app.core.pagination import (
    InvalidCursorError,
    cursor_datetime,
    cursor_int,
    cursor_uuid,
    decode_cursor,
    make_page,
)
from app.email import schemas
from app.email.db import audit, authorize, idem_insert, row_dict, tx
from app.email.errors import EmailError, not_found
from app.email.service import READ, WRITE, view_email
from app.models import MembershipRole

_SELECT = (
    "SELECT l.id, l.contact_id, ct.email, ct.name AS contact_name, l.product_id, l.stage, "
    "l.score, l.score_explanation, l.notes, l.owner_user_id, l.version, l.created_at, "
    "l.updated_at FROM leads l JOIN contacts ct ON ct.id = l.contact_id "
    "AND ct.tenant_id = l.tenant_id AND ct.workspace_id = l.workspace_id "
    "WHERE l.tenant_id = :t AND l.workspace_id = :w"
)


def score_lead(
    *, consent_method: str | None, source: str, has_product: bool
) -> tuple[int, list[dict[str, Any]]]:
    """Deterministic, explainable score from consent quality and intent signals."""
    rules: list[dict[str, Any]] = []
    if consent_method == "double_opt_in":
        rules.append({"rule": "confirmed_double_opt_in", "points": 40})
    elif consent_method == "imported_attested":
        rules.append({"rule": "attested_import_consent", "points": 20})
    if source == "signup_form":
        rules.append({"rule": "self_signup_form", "points": 30})
    if has_product:
        rules.append({"rule": "product_interest", "points": 20})
    return min(100, sum(rule["points"] for rule in rules)), rules


def _view(row: Any, role: MembershipRole) -> dict[str, Any]:
    data = row_dict(row)
    data["email"] = view_email(data["email"], role)
    return data


async def create_lead_in_tx(
    session: AsyncSession,
    t: UUID,
    w: UUID,
    contact_id: UUID,
    product_id: UUID | None,
    key: str,
    *,
    notes: str | None = None,
    owner_user_id: UUID | None = None,
) -> tuple[UUID, bool]:
    """Create a lead only when the contact has a granted consent; caller owns the transaction."""
    contact = (
        await session.execute(
            text(
                "SELECT source FROM contacts WHERE id = :c AND tenant_id = :t AND workspace_id = :w"
            ),
            {"c": contact_id, "t": t, "w": w},
        )
    ).one_or_none()
    if contact is None:
        raise EmailError("contact_not_found", 404)
    consent = (
        await session.execute(
            text(
                "SELECT method FROM consents c WHERE c.tenant_id = :t AND c.contact_id = :c "
                "AND c.status = 'granted' AND c.seq = (SELECT max(c2.seq) FROM consents c2 "
                "WHERE c2.tenant_id = c.tenant_id AND c2.contact_id = c.contact_id "
                "AND c2.purpose = c.purpose) ORDER BY c.seq DESC LIMIT 1"
            ),
            {"t": t, "c": contact_id},
        )
    ).one_or_none()
    if consent is None:
        raise EmailError("consent_required", 409)
    if product_id is not None:
        product = (
            await session.execute(
                text(
                    "SELECT 1 FROM products WHERE id = :p AND tenant_id = :t AND workspace_id = :w"
                ),
                {"p": product_id, "t": t, "w": w},
            )
        ).first()
        if product is None:
            raise EmailError("product_not_found", 404)
    if owner_user_id is not None:
        await _require_member(session, t, w, owner_user_id)
    score, rules = score_lead(
        consent_method=consent.method, source=contact.source, has_product=product_id is not None
    )
    existing = (
        await session.execute(
            text(
                "SELECT id FROM leads WHERE tenant_id = :t AND workspace_id = :w "
                "AND contact_id = :c AND product_id IS NOT DISTINCT FROM :p"
            ),
            {"t": t, "w": w, "c": contact_id, "p": product_id},
        )
    ).one_or_none()
    if existing is not None:
        return existing.id, False
    return await idem_insert(
        session,
        "leads",
        {
            "tenant_id": t,
            "workspace_id": w,
            "contact_id": contact_id,
            "product_id": product_id,
            "score": score,
            "score_explanation": rules,
            "notes": notes,
            "owner_user_id": owner_user_id,
            "idempotency_key": key,
        },
        json_columns=frozenset({"score_explanation"}),
    )


async def _require_member(session: AsyncSession, t: UUID, w: UUID, user_id: UUID) -> None:
    member = (
        await session.execute(
            text(
                "SELECT 1 FROM memberships WHERE tenant_id = :t AND workspace_id = :w "
                "AND user_id = :u AND status = 'active'"
            ),
            {"t": t, "w": w, "u": user_id},
        )
    ).first()
    if member is None:
        raise EmailError("owner_not_member", 422)


async def create_lead(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    body: schemas.LeadCreate,
    key: str,
) -> tuple[dict[str, Any], bool]:
    ctx = await authorize(session, identity, t, w, WRITE)
    async with tx(session, t, w):
        lead_id, created = await create_lead_in_tx(
            session, t, w, body.contact_id, body.product_id, key,
            notes=body.notes, owner_user_id=body.owner_user_id,
        )  # fmt: skip
        if created:
            await audit(session, ctx, "email.lead.created", "lead", lead_id, key)
        row = (
            await session.execute(
                text(_SELECT + " AND l.id = :id"), {"t": t, "w": w, "id": lead_id}
            )
        ).one()
    return _view(row, ctx.role), created


async def list_leads(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    *,
    stage: str | None,
    product_id: UUID | None,
    limit: int,
    offset: int,
    cursor: str | None = None,
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, READ)
    clause = ""
    params: dict[str, Any] = {"t": t, "w": w, "limit": limit + 1, "offset": offset}
    if cursor:
        try:
            score, created, ident = decode_cursor(cursor, 3)
            params["cs"], params["cc"], params["ci"] = (
                cursor_int(score),
                cursor_datetime(created),
                cursor_uuid(ident),
            )
        except InvalidCursorError as exc:
            raise EmailError("invalid_cursor", 422) from exc
        clause += " AND (l.score, l.created_at, l.id) < (:cs, :cc, :ci)"
        params["offset"] = 0
    if stage:
        clause += " AND l.stage = :stage"
        params["stage"] = stage
    if product_id:
        clause += " AND l.product_id = :product_id"
        params["product_id"] = product_id
    async with tx(session, t, w):
        rows = (
            await session.execute(
                text(
                    _SELECT
                    + clause
                    + " ORDER BY l.score DESC, l.created_at DESC, l.id DESC LIMIT :limit OFFSET :offset"
                ),
                params,
            )
        ).all()
    page = make_page(
        rows, limit, [_view(r, ctx.role) for r in rows], lambda r: (r.score, r.created_at, r.id)
    )
    return {"items": list(page), "limit": limit, "offset": offset, "next_cursor": page.next_cursor}


async def get_lead(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID, lead_id: UUID
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, READ)
    async with tx(session, t, w):
        row = (
            await session.execute(
                text(_SELECT + " AND l.id = :id"), {"t": t, "w": w, "id": lead_id}
            )
        ).one_or_none()
    if row is None:
        raise not_found()
    return _view(row, ctx.role)


async def update_lead(
    session: AsyncSession,
    identity: IdentityPrincipal,
    t: UUID,
    w: UUID,
    lead_id: UUID,
    body: schemas.LeadUpdate | schemas.LeadStage,
    key: str,
) -> dict[str, Any]:
    ctx = await authorize(session, identity, t, w, WRITE)
    changes = body.model_dump(exclude_unset=True, exclude={"version"})
    if not changes or changes.get("stage", "x") is None:
        raise EmailError("no_changes", 422)
    assignments = ", ".join(f"{column} = :{column}" for column in changes)
    async with tx(session, t, w):
        if changes.get("owner_user_id"):
            await _require_member(session, t, w, changes["owner_user_id"])
        row = (
            await session.execute(
                text(
                    f"UPDATE leads SET {assignments}, version = version + 1, updated_at = now() "
                    "WHERE id = :id AND tenant_id = :t AND workspace_id = :w AND version = :version "
                    "RETURNING id"
                ),
                {**changes, "id": lead_id, "t": t, "w": w, "version": body.version},
            )
        ).one_or_none()
        if row is None:
            exists = (
                await session.execute(
                    text(
                        "SELECT 1 FROM leads WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                    ),
                    {"id": lead_id, "t": t, "w": w},
                )
            ).first()
            raise not_found() if exists is None else EmailError("version_conflict", 409)
        action = "email.lead.stage_changed" if "stage" in changes else "email.lead.updated"
        await audit(session, ctx, action, "lead", lead_id, key)
        out = (
            await session.execute(
                text(_SELECT + " AND l.id = :id"), {"t": t, "w": w, "id": lead_id}
            )
        ).one()
    return _view(out, ctx.role)


async def delete_lead(
    session: AsyncSession, identity: IdentityPrincipal, t: UUID, w: UUID, lead_id: UUID, key: str
) -> None:
    ctx = await authorize(session, identity, t, w, WRITE)
    async with tx(session, t, w):
        row = (
            await session.execute(
                text(
                    "DELETE FROM leads WHERE id = :id AND tenant_id = :t AND workspace_id = :w RETURNING id"
                ),
                {"id": lead_id, "t": t, "w": w},
            )
        ).one_or_none()
        if row is None:
            raise not_found()
        await audit(session, ctx, "email.lead.deleted", "lead", lead_id, key)
