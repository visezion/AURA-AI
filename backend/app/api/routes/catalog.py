from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import Identity
from app.core.authorization import AuthorizationDeniedError
from app.core.catalog import (
    ProductSummary,
    WorkspaceChoice,
    identity_workspaces,
    workspace_products,
)
from app.core.database import get_database_session

router = APIRouter(prefix="/catalog", tags=["catalog"])


@router.get("/workspaces", response_model=list[WorkspaceChoice])
async def list_workspaces(
    identity: Identity,
    session: Annotated[AsyncSession, Depends(get_database_session)],
) -> list[WorkspaceChoice]:
    return await identity_workspaces(session, identity)


@router.get(
    "/tenants/{tenant_id}/workspaces/{workspace_id}/products",
    response_model=list[ProductSummary],
)
async def list_products(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: Annotated[AsyncSession, Depends(get_database_session)],
) -> list[ProductSummary]:
    try:
        return await workspace_products(session, identity, tenant_id, workspace_id)
    except AuthorizationDeniedError as exc:
        raise HTTPException(403, detail={"code": "access_denied"}) from exc
