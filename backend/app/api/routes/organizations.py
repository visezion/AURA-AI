from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import IdempotencyKey, Identity
from app.core import lifecycle
from app.core.config import Settings, get_settings
from app.core.database import get_database_session

router = APIRouter(tags=["organizations"])
Session = Annotated[AsyncSession, Depends(get_database_session)]

SLUG_PATTERN = r"^[a-z0-9]+(?:-[a-z0-9]+)*$"


class OrganizationRegistration(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=160)
    slug: str = Field(min_length=3, max_length=80, pattern=SLUG_PATTERN)
    workspace_name: str = Field(min_length=1, max_length=160)


class OrganizationResponse(BaseModel):
    tenant_id: UUID
    tenant_name: str
    workspace_id: UUID
    workspace_name: str
    membership_role: str


@router.post(
    "/organizations", response_model=OrganizationResponse, status_code=status.HTTP_201_CREATED
)
async def create_organization(
    payload: OrganizationRegistration,
    response: Response,
    identity: Identity,
    session: Session,
    settings: Annotated[Settings, Depends(get_settings)],
    idempotency_key: IdempotencyKey,
) -> lifecycle.OrganizationCreated:
    created = await lifecycle.create_organization(
        session,
        identity,
        settings,
        name=payload.name,
        slug=payload.slug,
        workspace_name=payload.workspace_name,
        idempotency_key=idempotency_key,
    )
    if created.idempotent_replay:
        response.status_code = status.HTTP_200_OK
    return created


@router.get("/tenants/{tenant_id}/export")
async def export_tenant(
    tenant_id: UUID, response: Response, identity: Identity, session: Session
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    return await lifecycle.export_tenant(session, identity, tenant_id)
