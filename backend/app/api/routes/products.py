from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Response, status
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal, get_current_identity
from app.core.authorization import AuthorizationDeniedError
from app.core.database import get_database_session
from app.core.entitlements import EntitlementDeniedError, IdempotencyConflictError
from app.core.products import ProductConflictError, RegisteredProduct, register_product

router = APIRouter(
    prefix="/tenants/{tenant_id}/workspaces/{workspace_id}/products", tags=["products"]
)


class ProductRegistration(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    slug: str = Field(min_length=2, max_length=80, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
    name: str = Field(min_length=1, max_length=160)
    description: str | None = Field(default=None, max_length=1000)

    @field_validator("description")
    @classmethod
    def empty_description_is_none(cls, value: str | None) -> str | None:
        return value or None


class ProductResponse(BaseModel):
    id: UUID
    tenant_id: UUID
    workspace_id: UUID
    slug: str
    name: str
    description: str | None
    status: str
    version: int
    idempotent_replay: bool


@router.post("", response_model=ProductResponse, status_code=status.HTTP_201_CREATED)
async def create_product(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: ProductRegistration,
    response: Response,
    identity: Annotated[IdentityPrincipal, Depends(get_current_identity)],
    session: Annotated[AsyncSession, Depends(get_database_session)],
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key", min_length=1, max_length=120)],
) -> RegisteredProduct:
    normalized_key = idempotency_key.strip()
    if not normalized_key:
        raise HTTPException(status_code=422, detail={"code": "invalid_idempotency_key"})
    try:
        product = await register_product(
            session,
            identity,
            tenant_id,
            workspace_id,
            slug=payload.slug,
            name=payload.name,
            description=payload.description,
            idempotency_key=normalized_key,
        )
    except AuthorizationDeniedError as exc:
        raise HTTPException(status_code=403, detail={"code": "access_denied"}) from exc
    except EntitlementDeniedError as exc:
        raise HTTPException(status_code=403, detail={"code": exc.code}) from exc
    except (IdempotencyConflictError, ProductConflictError) as exc:
        code = getattr(exc, "code", "idempotency_conflict")
        raise HTTPException(status_code=409, detail={"code": code}) from exc

    if product.idempotent_replay:
        response.status_code = status.HTTP_200_OK
    return product
