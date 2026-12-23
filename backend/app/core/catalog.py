from uuid import UUID

from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.tenancy import tenant_transaction


class WorkspaceChoice(BaseModel):
    tenant_id: UUID
    tenant_name: str
    workspace_id: UUID
    workspace_name: str
    membership_role: str


class ProductSummary(BaseModel):
    id: UUID
    slug: str
    name: str
    status: str


async def identity_workspaces(
    session: AsyncSession, identity: IdentityPrincipal
) -> list[WorkspaceChoice]:
    async with session.begin():
        await session.execute(text("SET LOCAL ROLE aura_runtime"))
        rows = (
            await session.execute(
                text("SELECT * FROM list_identity_workspaces(:issuer, :subject)"),
                {"issuer": identity.issuer, "subject": identity.subject},
            )
        ).all()
        return [WorkspaceChoice.model_validate(row._mapping) for row in rows]


async def workspace_products(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID, workspace_id: UUID
) -> list[ProductSummary]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    "SELECT id, slug, name, status FROM products "
                    "WHERE tenant_id = :tenant_id AND workspace_id = :workspace_id "
                    "ORDER BY created_at DESC, id DESC LIMIT 50"
                ),
                {"tenant_id": tenant_id, "workspace_id": workspace_id},
            )
        ).all()
        return [ProductSummary.model_validate(row._mapping) for row in rows]
