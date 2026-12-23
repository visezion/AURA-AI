from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import IdempotencyKey, Identity
from app.api.routes.organizations import SLUG_PATTERN
from app.core import lifecycle
from app.core.database import get_database_session

router = APIRouter(prefix="/tenants/{tenant_id}/workspaces", tags=["workspaces"])
Session = Annotated[AsyncSession, Depends(get_database_session)]


class WorkspaceCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=160)
    slug: str = Field(min_length=2, max_length=80, pattern=SLUG_PATTERN)


class WorkspaceUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=160)
    version: int = Field(ge=1)


class VersionedAction(BaseModel):
    version: int = Field(ge=1)


@router.get("", response_model=list[lifecycle.WorkspaceView])
async def list_workspaces(
    tenant_id: UUID, identity: Identity, session: Session
) -> list[lifecycle.WorkspaceView]:
    return await lifecycle.list_workspaces(session, identity, tenant_id)


@router.post("", response_model=lifecycle.WorkspaceView, status_code=status.HTTP_201_CREATED)
async def create_workspace(
    tenant_id: UUID,
    payload: WorkspaceCreate,
    response: Response,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> lifecycle.WorkspaceView:
    workspace, replay = await lifecycle.create_workspace(
        session,
        identity,
        tenant_id,
        name=payload.name,
        slug=payload.slug,
        idempotency_key=idempotency_key,
    )
    if replay:
        response.status_code = status.HTTP_200_OK
    return workspace


@router.patch("/{workspace_id}", response_model=lifecycle.WorkspaceView)
async def update_workspace(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: WorkspaceUpdate,
    identity: Identity,
    session: Session,
) -> lifecycle.WorkspaceView:
    return await lifecycle.change_workspace(
        session,
        identity,
        tenant_id,
        workspace_id,
        version=payload.version,
        action="update",
        name=payload.name,
    )


@router.post("/{workspace_id}/archive", response_model=lifecycle.WorkspaceView)
async def archive_workspace(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: VersionedAction,
    identity: Identity,
    session: Session,
) -> lifecycle.WorkspaceView:
    return await lifecycle.change_workspace(
        session, identity, tenant_id, workspace_id, version=payload.version, action="archive"
    )


@router.post("/{workspace_id}/restore", response_model=lifecycle.WorkspaceView)
async def restore_workspace(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: VersionedAction,
    identity: Identity,
    session: Session,
) -> lifecycle.WorkspaceView:
    return await lifecycle.change_workspace(
        session, identity, tenant_id, workspace_id, version=payload.version, action="restore"
    )
