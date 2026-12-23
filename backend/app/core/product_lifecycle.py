"""Product listing, update, archive/restore and brand/audience profile (AURA-018).

Quota semantics: ``products.count`` usage events are append-only and positive, so archiving a
product does not release the unit consumed at registration. Restoring re-checks the entitlement
against the number of currently active products (a stock check) and does not consume again.
"""
# ruff: noqa: S608 - SQL fragments are static column lists; all values are bound parameters.

import base64
import binascii
import json
from datetime import datetime
from typing import Any
from uuid import UUID

from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.lifecycle import LifecycleError, ensure_stock_capacity, record_audit
from app.core.products import PRODUCT_ENTITLEMENT
from app.core.tenancy import tenant_transaction

_PRODUCT_COLUMNS = (
    "id, tenant_id, workspace_id, slug, name, description, status::text AS status, "
    "version, created_at"
)


class ProductView(BaseModel):
    id: UUID
    tenant_id: UUID
    workspace_id: UUID
    slug: str
    name: str
    description: str | None
    status: str
    version: int


class ProfileView(BaseModel):
    website_url: str | None
    value_proposition: str | None
    target_audiences: list[str]
    tone: str | None
    languages: list[str]
    version: int


class ProductDetail(ProductView):
    profile: ProfileView | None


class ProductPage(BaseModel):
    items: list[ProductView]
    next_cursor: str | None


def _view(row: Any) -> ProductView:
    return ProductView.model_validate(row._mapping)


def encode_cursor(created_at: datetime, product_id: UUID) -> str:
    raw = json.dumps([created_at.isoformat(), str(product_id)]).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_cursor(cursor: str) -> tuple[datetime, UUID]:
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
        created_at, product_id = json.loads(raw)
        return datetime.fromisoformat(created_at), UUID(product_id)
    except (ValueError, TypeError, binascii.Error) as exc:
        raise LifecycleError("invalid_cursor", 422) from exc


async def list_products(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    status: str,
    limit: int,
    cursor: str | None,
) -> ProductPage:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    conditions = ["tenant_id = :tenant_id", "workspace_id = :workspace_id"]
    params: dict[str, Any] = {
        "tenant_id": tenant_id,
        "workspace_id": workspace_id,
        "limit": limit + 1,
    }
    if status in ("active", "archived"):
        conditions.append(f"status = '{status}'")
    if cursor:
        params["cursor_at"], params["cursor_id"] = decode_cursor(cursor)
        conditions.append("(created_at, id) < (:cursor_at, :cursor_id)")
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    f"SELECT {_PRODUCT_COLUMNS} FROM products WHERE {' AND '.join(conditions)} "
                    "ORDER BY created_at DESC, id DESC LIMIT :limit"
                ),
                params,
            )
        ).all()
    page = rows[:limit]
    next_cursor = (
        encode_cursor(page[-1].created_at, page[-1].id) if len(rows) > limit and page else None
    )
    return ProductPage(items=[_view(row) for row in page], next_cursor=next_cursor)


async def _profile(session: AsyncSession, tenant_id: UUID, workspace_id: UUID, product_id: UUID):
    row = (
        await session.execute(
            text(
                "SELECT website_url, value_proposition, target_audiences, tone, languages, "
                "version FROM product_profiles WHERE product_id = :product_id "
                "AND tenant_id = :tenant_id AND workspace_id = :workspace_id"
            ),
            {"product_id": product_id, "tenant_id": tenant_id, "workspace_id": workspace_id},
        )
    ).one_or_none()
    if row is None:
        return None
    data = dict(row._mapping)
    for key in ("target_audiences", "languages"):
        if isinstance(data[key], str):
            data[key] = json.loads(data[key])
    return ProfileView.model_validate(data)


async def get_product(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
) -> ProductDetail:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = await _select_product(session, tenant_id, workspace_id, product_id)
        profile = await _profile(session, tenant_id, workspace_id, product_id)
    return ProductDetail(**_view(row).model_dump(), profile=profile)


async def _select_product(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    *,
    lock: bool = False,
):
    row = (
        await session.execute(
            text(
                f"SELECT {_PRODUCT_COLUMNS} FROM products WHERE id = :id "
                "AND tenant_id = :tenant_id AND workspace_id = :workspace_id"
                + (" FOR UPDATE" if lock else "")
            ),
            {"id": product_id, "tenant_id": tenant_id, "workspace_id": workspace_id},
        )
    ).one_or_none()
    if row is None:
        raise LifecycleError("not_found", 404)
    return row


async def change_product(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    *,
    version: int,
    action: str,
    changes: dict[str, Any] | None = None,
) -> ProductView:
    """Apply ``update``, ``archive`` or ``restore`` with optimistic concurrency."""
    ctx = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    changes = changes or {}
    async with tenant_transaction(session, tenant_id, workspace_id):
        current = await _select_product(session, tenant_id, workspace_id, product_id, lock=True)
        if current.version != version:
            raise LifecycleError("version_conflict", 409)
        new_status = current.status
        if action == "archive":
            if current.status != "active":
                raise LifecycleError("invalid_state", 409)
            new_status = "archived"
        elif action == "restore":
            if current.status != "archived":
                raise LifecycleError("invalid_state", 409)
            active = (
                await session.execute(
                    text(
                        "SELECT count(*) FROM products WHERE tenant_id = :tenant_id "
                        "AND status = 'active'"
                    ),
                    {"tenant_id": tenant_id},
                )
            ).scalar_one()
            await ensure_stock_capacity(session, tenant_id, PRODUCT_ENTITLEMENT, active)
            new_status = "active"
        elif current.status != "active":
            raise LifecycleError("product_archived", 409)
        name = changes.get("name", current.name)
        description = (
            (changes["description"] or None) if "description" in changes else current.description
        )
        updated = (
            await session.execute(
                text(
                    "UPDATE products SET name = :name, description = :description, "
                    "status = CAST(:status AS product_status), version = version + 1, "
                    "updated_at = now() WHERE id = :id AND tenant_id = :tenant_id "
                    "AND workspace_id = :workspace_id "
                    f"RETURNING {_PRODUCT_COLUMNS}"
                ),
                {
                    "name": name,
                    "description": description,
                    "status": new_status,
                    "id": product_id,
                    "tenant_id": tenant_id,
                    "workspace_id": workspace_id,
                },
            )
        ).one()
        await record_audit(
            session,
            tenant_id,
            workspace_id,
            ctx.user_id,
            f"product.{'updated' if action == 'update' else action + 'd'}",
            "product",
            product_id,
        )
    return _view(updated)


async def put_profile(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    *,
    version: int,
    website_url: str | None,
    value_proposition: str | None,
    target_audiences: list[str],
    tone: str | None,
    languages: list[str],
) -> ProfileView:
    """Create (``version`` = 0) or replace (``version`` = current) the product profile."""
    ctx = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    values = {
        "product_id": product_id,
        "tenant_id": tenant_id,
        "workspace_id": workspace_id,
        "website_url": website_url,
        "value_proposition": value_proposition,
        "tone": tone,
        "audiences": json.dumps(target_audiences),
        "languages": json.dumps(languages),
    }
    try:
        async with tenant_transaction(session, tenant_id, workspace_id):
            product = await _select_product(session, tenant_id, workspace_id, product_id, lock=True)
            if product.status != "active":
                raise LifecycleError("product_archived", 409)
            current = await _profile(session, tenant_id, workspace_id, product_id)
            if (current.version if current else 0) != version:
                raise LifecycleError("version_conflict", 409)
            if current is None:
                sql = (
                    "INSERT INTO product_profiles (product_id, tenant_id, workspace_id, "
                    "website_url, value_proposition, target_audiences, tone, languages) "
                    "VALUES (:product_id, :tenant_id, :workspace_id, :website_url, "
                    ":value_proposition, CAST(:audiences AS jsonb), :tone, "
                    "CAST(:languages AS jsonb))"
                )
            else:
                sql = (
                    "UPDATE product_profiles SET website_url = :website_url, "
                    "value_proposition = :value_proposition, "
                    "target_audiences = CAST(:audiences AS jsonb), tone = :tone, "
                    "languages = CAST(:languages AS jsonb), version = version + 1, "
                    "updated_at = now() WHERE product_id = :product_id "
                    "AND tenant_id = :tenant_id AND workspace_id = :workspace_id"
                )
            await session.execute(text(sql), values)
            await record_audit(
                session,
                tenant_id,
                workspace_id,
                ctx.user_id,
                "product.profile_updated",
                "product",
                product_id,
            )
            profile = await _profile(session, tenant_id, workspace_id, product_id)
    except IntegrityError as exc:
        raise LifecycleError("version_conflict", 409) from exc
    assert profile is not None
    return profile
