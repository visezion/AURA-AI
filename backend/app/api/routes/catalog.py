from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Cookie, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.routes.browser_session import get_browser_session_service
from app.core.authorization import AuthorizationDeniedError
from app.core.browser_session import BrowserSessionService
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
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
    session: Annotated[AsyncSession, Depends(get_database_session)],
    aura_session: Annotated[str | None, Cookie()] = None,
) -> list[WorkspaceChoice]:
    return await identity_workspaces(session, await service.identity(aura_session))


@router.get(
    "/tenants/{tenant_id}/workspaces/{workspace_id}/products",
    response_model=list[ProductSummary],
)
async def list_products(
    tenant_id: UUID,
    workspace_id: UUID,
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
    session: Annotated[AsyncSession, Depends(get_database_session)],
    aura_session: Annotated[str | None, Cookie()] = None,
) -> list[ProductSummary]:
    try:
        return await workspace_products(
            session, await service.identity(aura_session), tenant_id, workspace_id
        )
    except AuthorizationDeniedError as exc:
        raise HTTPException(403, detail={"code": "access_denied"}) from exc
