from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import Identity
from app.core import access_tokens as service
from app.core.authorization import AuthorizationDeniedError
from app.core.database import get_database_session

router = APIRouter(
    prefix="/tenants/{tenant_id}/workspaces/{workspace_id}/access-tokens", tags=["access-tokens"]
)
Session = Annotated[AsyncSession, Depends(get_database_session)]

Scope = Literal[
    "workspace:read",
    "knowledge:read",
    "knowledge:write",
    "research:run",
    "content:write",
    "content:approve",
    "campaigns:write",
    "publish:schedule",
]


class TokenCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=80)
    role: Literal["viewer", "operator", "admin"] = "operator"
    scopes: list[Scope] = Field(
        default_factory=lambda: list(service.DEFAULT_SCOPES), min_length=1, max_length=8
    )
    expires_in_days: int = Field(default=service.DEFAULT_EXPIRY_DAYS, ge=1, le=365)


class TokenView(BaseModel):
    id: UUID
    name: str
    role: str
    scopes: list[str]
    status: Literal["active", "expired", "revoked"]
    expires_at: datetime
    created_at: datetime
    last_used_at: datetime | None
    last_used_ip: str | None
    last_client_name: str | None = None
    last_client_version: str | None = None
    last_client_at: datetime | None = None
    revoked_at: datetime | None
    created_by_me: bool


class TokenCreated(TokenView):
    token: str  # shown exactly once


async def _guard(awaitable):
    try:
        return await awaitable
    except AuthorizationDeniedError as exc:
        raise HTTPException(403, detail={"code": "access_denied"}) from exc
    except service.AccessTokenError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from exc


@router.post("", response_model=TokenCreated, status_code=status.HTTP_201_CREATED)
async def create_token(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: TokenCreate,
    identity: Identity,
    session: Session,
    response: Response,
) -> dict:
    response.headers["Cache-Control"] = "no-store"
    return await _guard(
        service.create_access_token(
            session, identity, tenant_id, workspace_id, name=payload.name, role=payload.role,
            scopes=list(payload.scopes), expires_in_days=payload.expires_in_days,
        )
    )  # fmt: skip


@router.get("", response_model=list[TokenView])
async def list_tokens(
    tenant_id: UUID, workspace_id: UUID, identity: Identity, session: Session
) -> list[dict]:
    return await _guard(service.list_access_tokens(session, identity, tenant_id, workspace_id))


@router.delete("/{token_id}", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_token(
    tenant_id: UUID, workspace_id: UUID, token_id: UUID, identity: Identity, session: Session
) -> Response:
    await _guard(service.revoke_access_token(session, identity, tenant_id, workspace_id, token_id))
    return Response(status_code=status.HTTP_204_NO_CONTENT)
