from dataclasses import dataclass
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.entitlements import commit_reservation, reserve_quota
from app.core.tenancy import tenant_transaction

PRODUCT_ENTITLEMENT = "products.count"


class ProductConflictError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class RegisteredProduct:
    id: UUID
    tenant_id: UUID
    workspace_id: UUID
    slug: str
    name: str
    description: str | None
    status: str
    version: int
    idempotent_replay: bool


async def register_product(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    slug: str,
    name: str,
    description: str | None,
    idempotency_key: str,
) -> RegisteredProduct:
    authorization = await authorize_membership(
        session,
        identity,
        tenant_id,
        workspace_id,
        Permission.WORKSPACE_WRITE,
    )
    existing = await _find_product(session, tenant_id, workspace_id, idempotency_key)
    if existing is not None:
        _ensure_replay_matches(existing, slug, name, description)
        reservation = await reserve_quota(
            session,
            tenant_id,
            workspace_id,
            PRODUCT_ENTITLEMENT,
            1,
            _reservation_key(idempotency_key),
        )
        await commit_reservation(session, tenant_id, workspace_id, reservation.reservation_id)
        return _registered(existing, replay=True)

    reservation = await reserve_quota(
        session,
        tenant_id,
        workspace_id,
        PRODUCT_ENTITLEMENT,
        1,
        _reservation_key(idempotency_key),
    )
    product_id = uuid4()
    try:
        async with tenant_transaction(session, tenant_id, workspace_id):
            created = (
                await session.execute(
                    text(
                        "INSERT INTO products "
                        "(id, tenant_id, workspace_id, slug, name, description, status, "
                        "version, idempotency_key) VALUES "
                        "(:id, :tenant_id, :workspace_id, :slug, :name, :description, "
                        "'active', 1, :idempotency_key) "
                        "RETURNING id, tenant_id, workspace_id, slug, name, description, "
                        "status, version"
                    ),
                    {
                        "id": product_id,
                        "tenant_id": tenant_id,
                        "workspace_id": workspace_id,
                        "slug": slug,
                        "name": name,
                        "description": description,
                        "idempotency_key": idempotency_key,
                    },
                )
            ).one()
            await session.execute(
                text(
                    "INSERT INTO audit_events "
                    "(id, tenant_id, workspace_id, actor_user_id, action, resource_type, "
                    "resource_id, idempotency_key) VALUES "
                    "(:id, :tenant_id, :workspace_id, :actor_user_id, 'product.created', "
                    "'product', :resource_id, :idempotency_key)"
                ),
                {
                    "id": uuid4(),
                    "tenant_id": tenant_id,
                    "workspace_id": workspace_id,
                    "actor_user_id": authorization.user_id,
                    "resource_id": product_id,
                    "idempotency_key": idempotency_key,
                },
            )
    except IntegrityError as exc:
        existing = await _find_product(session, tenant_id, workspace_id, idempotency_key)
        if existing is None:
            raise ProductConflictError("product_slug_conflict") from exc
        _ensure_replay_matches(existing, slug, name, description)
        created = existing

    await commit_reservation(session, tenant_id, workspace_id, reservation.reservation_id)
    return _registered(created, replay=reservation.idempotent_replay)


async def _find_product(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, idempotency_key: str
):
    async with tenant_transaction(session, tenant_id, workspace_id):
        return (
            await session.execute(
                text(
                    "SELECT id, tenant_id, workspace_id, slug, name, description, status, "
                    "version FROM products WHERE tenant_id = :tenant_id "
                    "AND workspace_id = :workspace_id AND idempotency_key = :idempotency_key"
                ),
                {
                    "tenant_id": tenant_id,
                    "workspace_id": workspace_id,
                    "idempotency_key": idempotency_key,
                },
            )
        ).one_or_none()


def _ensure_replay_matches(existing, slug: str, name: str, description: str | None) -> None:
    if (existing.slug, existing.name, existing.description) != (slug, name, description):
        raise ProductConflictError("idempotency_conflict")


def _registered(row, *, replay: bool) -> RegisteredProduct:
    return RegisteredProduct(
        id=row.id,
        tenant_id=row.tenant_id,
        workspace_id=row.workspace_id,
        slug=row.slug,
        name=row.name,
        description=row.description,
        status=row.status,
        version=row.version,
        idempotent_replay=replay,
    )


def _reservation_key(idempotency_key: str) -> str:
    return f"product:create:{idempotency_key}"
