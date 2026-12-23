import re
from typing import Annotated, Literal
from urllib.parse import urlparse
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import IdempotencyKey, Identity, request_identity
from app.core import product_lifecycle as lifecycle
from app.core.authorization import AuthorizationDeniedError
from app.core.database import get_database_session
from app.core.entitlements import EntitlementDeniedError, IdempotencyConflictError
from app.core.products import ProductConflictError, RegisteredProduct, register_product

# Backward-compatible name for the shared request identity dependency.
product_identity = request_identity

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
    identity: Identity,
    session: Annotated[AsyncSession, Depends(get_database_session)],
    idempotency_key: IdempotencyKey,
) -> RegisteredProduct:
    try:
        product = await register_product(
            session,
            identity,
            tenant_id,
            workspace_id,
            slug=payload.slug,
            name=payload.name,
            description=payload.description,
            idempotency_key=idempotency_key,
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


LANGUAGE_TAG = re.compile(r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$")
Session = Annotated[AsyncSession, Depends(get_database_session)]


class ProductUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    name: str | None = Field(default=None, min_length=1, max_length=160)
    description: str | None = Field(default=None, max_length=1000)
    version: int = Field(ge=1)

    @model_validator(mode="after")
    def require_a_change(self) -> ProductUpdate:
        if not ({"name", "description"} & self.model_fields_set):
            raise ValueError("name or description is required")
        if "name" in self.model_fields_set and self.name is None:
            raise ValueError("name cannot be null")
        return self


class VersionedAction(BaseModel):
    version: int = Field(ge=1)


class ProfileUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    website_url: str | None = Field(default=None, max_length=2048)
    value_proposition: str | None = Field(default=None, max_length=2000)
    target_audiences: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(
        default_factory=list, max_length=20
    )
    tone: str | None = Field(default=None, max_length=200)
    languages: list[str] = Field(default_factory=list, max_length=20)
    version: int = Field(ge=0)

    @field_validator("website_url")
    @classmethod
    def http_url_only(cls, value: str | None) -> str | None:
        if not value:
            return None
        parsed = urlparse(value)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError("website_url must be an http(s) URL")
        return value

    @field_validator("languages")
    @classmethod
    def language_tags(cls, value: list[str]) -> list[str]:
        if any(not LANGUAGE_TAG.fullmatch(tag) for tag in value):
            raise ValueError("languages must be BCP 47 style tags")
        return value


@router.get("", response_model=lifecycle.ProductPage)
async def list_workspace_products(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: Session,
    status_filter: Annotated[
        Literal["active", "archived", "all"], Query(alias="status")
    ] = "active",
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
) -> lifecycle.ProductPage:
    return await lifecycle.list_products(
        session, identity, tenant_id, workspace_id, status=status_filter, limit=limit, cursor=cursor
    )


@router.get("/{product_id}", response_model=lifecycle.ProductDetail)
async def get_product(
    tenant_id: UUID, workspace_id: UUID, product_id: UUID, identity: Identity, session: Session
) -> lifecycle.ProductDetail:
    return await lifecycle.get_product(session, identity, tenant_id, workspace_id, product_id)


@router.patch("/{product_id}", response_model=lifecycle.ProductView)
async def update_product(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    payload: ProductUpdate,
    identity: Identity,
    session: Session,
) -> lifecycle.ProductView:
    return await lifecycle.change_product(
        session,
        identity,
        tenant_id,
        workspace_id,
        product_id,
        version=payload.version,
        action="update",
        changes=payload.model_dump(exclude_unset=True, exclude={"version"}),
    )


@router.post("/{product_id}/archive", response_model=lifecycle.ProductView)
async def archive_product(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    payload: VersionedAction,
    identity: Identity,
    session: Session,
) -> lifecycle.ProductView:
    return await lifecycle.change_product(
        session,
        identity,
        tenant_id,
        workspace_id,
        product_id,
        version=payload.version,
        action="archive",
    )


@router.post("/{product_id}/restore", response_model=lifecycle.ProductView)
async def restore_product(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    payload: VersionedAction,
    identity: Identity,
    session: Session,
) -> lifecycle.ProductView:
    return await lifecycle.change_product(
        session,
        identity,
        tenant_id,
        workspace_id,
        product_id,
        version=payload.version,
        action="restore",
    )


@router.put("/{product_id}/profile", response_model=lifecycle.ProfileView)
async def put_product_profile(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    payload: ProfileUpdate,
    identity: Identity,
    session: Session,
) -> lifecycle.ProfileView:
    return await lifecycle.put_profile(
        session,
        identity,
        tenant_id,
        workspace_id,
        product_id,
        version=payload.version,
        website_url=payload.website_url,
        value_proposition=payload.value_proposition or None,
        target_audiences=payload.target_audiences,
        tone=payload.tone or None,
        languages=payload.languages,
    )
