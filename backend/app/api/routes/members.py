from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import IdempotencyKey, Identity
from app.core import lifecycle
from app.core.database import get_database_session

router = APIRouter(tags=["members"])
Session = Annotated[AsyncSession, Depends(get_database_session)]
Role = Literal["owner", "admin", "operator", "viewer"]
EMAIL_PATTERN = r"^[^@\s]{1,64}@[^@\s]{1,255}\.[^@\s]{2,63}$"


class MemberUpdate(BaseModel):
    role: Role
    version: int = Field(ge=1)


class InvitationCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    email: str = Field(max_length=320, pattern=EMAIL_PATTERN)
    role: Role
    workspace_id: UUID


class InvitationCreatedResponse(BaseModel):
    invitation_id: UUID
    expires_at: datetime
    accept_token: str | None


class InvitationAccept(BaseModel):
    token: str = Field(min_length=20, max_length=200)


class AcceptedResponse(BaseModel):
    membership_id: UUID
    tenant_id: UUID
    workspace_id: UUID
    role: str


@router.get("/tenants/{tenant_id}/members", response_model=list[lifecycle.MemberView])
async def list_members(
    tenant_id: UUID, identity: Identity, session: Session
) -> list[lifecycle.MemberView]:
    return await lifecycle.list_members(session, identity, tenant_id)


@router.patch("/tenants/{tenant_id}/members/{membership_id}", response_model=lifecycle.MemberView)
async def update_member(
    tenant_id: UUID,
    membership_id: UUID,
    payload: MemberUpdate,
    identity: Identity,
    session: Session,
) -> lifecycle.MemberView:
    return await lifecycle.update_member_role(
        session,
        identity,
        tenant_id,
        membership_id,
        role=payload.role,
        version=payload.version,
    )


@router.delete("/tenants/{tenant_id}/members/{membership_id}", status_code=204)
async def remove_member(
    tenant_id: UUID, membership_id: UUID, identity: Identity, session: Session
) -> None:
    await lifecycle.remove_member(session, identity, tenant_id, membership_id)


@router.get("/tenants/{tenant_id}/invitations", response_model=list[lifecycle.InvitationView])
async def list_invitations(
    tenant_id: UUID, identity: Identity, session: Session
) -> list[lifecycle.InvitationView]:
    return await lifecycle.list_invitations(session, identity, tenant_id)


@router.post(
    "/tenants/{tenant_id}/invitations",
    response_model=InvitationCreatedResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_invitation(
    tenant_id: UUID,
    payload: InvitationCreate,
    response: Response,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> lifecycle.InvitationCreated:
    created = await lifecycle.create_invitation(
        session,
        identity,
        tenant_id,
        email=payload.email,
        role=payload.role,
        workspace_id=payload.workspace_id,
        idempotency_key=idempotency_key,
    )
    response.headers["Cache-Control"] = "no-store"
    if created.idempotent_replay:
        response.status_code = status.HTTP_200_OK
    return created


@router.delete("/tenants/{tenant_id}/invitations/{invitation_id}", status_code=204)
async def revoke_invitation(
    tenant_id: UUID, invitation_id: UUID, identity: Identity, session: Session
) -> None:
    await lifecycle.revoke_invitation(session, identity, tenant_id, invitation_id)


@router.post("/invitations/accept", response_model=AcceptedResponse)
async def accept_invitation(
    payload: InvitationAccept, response: Response, identity: Identity, session: Session
) -> lifecycle.AcceptedInvitation:
    response.headers["Cache-Control"] = "no-store"
    return await lifecycle.accept_invitation(session, identity, payload.token)
