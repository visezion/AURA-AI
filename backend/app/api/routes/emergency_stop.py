from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

# TODO(merge): use app.api.deps.request_identity
from app.api.routes.products import product_identity
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.database import get_database_session
from app.core.emergency import engage_stop, list_active_stops, release_stop
from app.models import StopCapability

router = APIRouter(prefix="/tenants/{tenant_id}/emergency-stop", tags=["emergency-stop"])

IdempotencyKey = Annotated[str, Header(alias="Idempotency-Key", min_length=1, max_length=120)]


class EngageRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    capability: StopCapability = StopCapability.ALL
    reason: str = Field(min_length=3, max_length=500)


class StopResponse(BaseModel):
    id: UUID
    tenant_id: UUID | None
    scope: str
    capability: str
    reason: str
    engaged_at: datetime
    idempotent_replay: bool = False


def _denied() -> HTTPException:
    return HTTPException(status_code=403, detail={"code": "access_denied"})


@router.get("", response_model=list[StopResponse])
async def get_emergency_stops(
    tenant_id: UUID,
    identity: Annotated[IdentityPrincipal, Depends(product_identity)],
    session: Annotated[AsyncSession, Depends(get_database_session)],
):
    try:
        return await list_active_stops(session, identity, tenant_id)
    except AuthorizationDeniedError as exc:
        raise _denied() from exc


@router.post("", response_model=StopResponse, status_code=status.HTTP_201_CREATED)
async def post_emergency_stop(
    tenant_id: UUID,
    payload: EngageRequest,
    response: Response,
    identity: Annotated[IdentityPrincipal, Depends(product_identity)],
    session: Annotated[AsyncSession, Depends(get_database_session)],
    idempotency_key: IdempotencyKey,
):
    try:
        record = await engage_stop(
            session,
            identity,
            tenant_id,
            payload.capability,
            payload.reason,
            idempotency_key.strip(),
        )
    except AuthorizationDeniedError as exc:
        raise _denied() from exc
    if record.idempotent_replay:
        response.status_code = status.HTTP_200_OK
    return record


@router.delete("", status_code=status.HTTP_204_NO_CONTENT)
async def delete_emergency_stop(
    tenant_id: UUID,
    identity: Annotated[IdentityPrincipal, Depends(product_identity)],
    session: Annotated[AsyncSession, Depends(get_database_session)],
    idempotency_key: IdempotencyKey,
    capability: StopCapability = StopCapability.ALL,
) -> Response:
    try:
        await release_stop(session, identity, tenant_id, capability, idempotency_key.strip())
    except AuthorizationDeniedError as exc:
        raise _denied() from exc
    return Response(status_code=status.HTTP_204_NO_CONTENT)
