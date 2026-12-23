"""Authenticated analytics management API (sites, tracked links, summaries, insights)."""

import re
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy.ext.asyncio import AsyncSession

from app.analytics import insights as insight_engine
from app.analytics import service
from app.analytics.collector import invalidate_link_cache, invalidate_site_cache
from app.analytics.privacy import PROP_KEY_PATTERN
from app.api.deps import IdempotencyKey, Identity
from app.core.authorization import Permission, authorize_membership
from app.core.cache import get_cache
from app.core.config import get_settings
from app.core.database import get_database_session
from app.core.pagination import InvalidCursorError, set_next_cursor

router = APIRouter(
    prefix="/tenants/{tenant_id}/workspaces/{workspace_id}/analytics", tags=["analytics"]
)
Session = Annotated[AsyncSession, Depends(get_database_session)]
UTM_VALUE = re.compile(r"^[A-Za-z0-9_.~:+/ -]{1,120}$")


@contextmanager
def _errors() -> Iterator[None]:
    try:
        yield
    except service.AnalyticsError as exc:
        raise HTTPException(exc.status_code, detail={"code": exc.code}) from exc
    except InvalidCursorError as exc:
        raise HTTPException(422, detail={"code": "invalid_cursor"}) from exc
    except ValueError as exc:
        raise HTTPException(422, detail={"code": "invalid_request", "message": str(exc)}) from exc


def _base_url(request: Request) -> str:
    return (get_settings().public_base_url or str(request.base_url)).rstrip("/")


# --- schemas ----------------------------------------------------------------------------------


class SiteCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    name: str = Field(min_length=1, max_length=120)
    product_id: UUID | None = None
    domains: list[str] = Field(min_length=1, max_length=10)
    props_allowlist: list[str] = Field(default_factory=list, max_length=10)
    retention_days: int = Field(default=90, ge=7, le=730)

    @field_validator("props_allowlist")
    @classmethod
    def valid_prop_keys(cls, value: list[str]) -> list[str]:
        if any(not PROP_KEY_PATTERN.fullmatch(key) for key in value):
            raise ValueError("props_allowlist keys must match [a-z0-9_]{1,32}")
        return sorted(set(value))


class SiteUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    version: int = Field(ge=1)
    name: str | None = Field(default=None, min_length=1, max_length=120)
    product_id: UUID | None = None
    domains: list[str] | None = Field(default=None, min_length=1, max_length=10)
    props_allowlist: list[str] | None = Field(default=None, max_length=10)
    status: Literal["active", "paused"] | None = None
    retention_days: int | None = Field(default=None, ge=7, le=730)

    @model_validator(mode="after")
    def require_a_change(self) -> SiteUpdate:
        changed = self.model_fields_set - {"version"}
        if not changed:
            raise ValueError("at least one field is required")
        for name in ("name", "domains", "props_allowlist", "status", "retention_days"):
            if name in changed and getattr(self, name) is None:
                raise ValueError(f"{name} cannot be null")
        if self.props_allowlist and any(
            not PROP_KEY_PATTERN.fullmatch(key) for key in self.props_allowlist
        ):
            raise ValueError("props_allowlist keys must match [a-z0-9_]{1,32}")
        return self


class SiteView(BaseModel):
    id: UUID
    tenant_id: UUID
    workspace_id: UUID
    product_id: UUID | None
    name: str
    site_key: str
    domains: list[str]
    props_allowlist: list[str]
    status: str
    retention_days: int
    data_through: datetime | None
    version: int
    created_at: datetime
    updated_at: datetime
    snippet: str


class _LinkFields(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    @field_validator(
        "utm_source",
        "utm_medium",
        "utm_campaign",
        "utm_content",
        "utm_term",
        check_fields=False,
    )
    @classmethod
    def valid_utm(cls, value: str | None) -> str | None:
        if value in (None, ""):
            return None
        if not UTM_VALUE.fullmatch(value):
            raise ValueError("utm values may contain letters, digits and _ . ~ : + / - space")
        return value

    @field_validator("destination_url", check_fields=False)
    @classmethod
    def valid_destination(cls, value: str | None) -> str | None:
        return None if value is None else service.validate_destination(value)


class LinkCreate(_LinkFields):
    destination_url: str = Field(min_length=8, max_length=2000)
    label: str | None = Field(default=None, max_length=200)
    product_id: UUID | None = None
    campaign_id: UUID | None = None
    publication_id: UUID | None = None
    content_id: UUID | None = None
    utm_source: str | None = None
    utm_medium: str | None = None
    utm_campaign: str | None = None
    utm_content: str | None = None
    utm_term: str | None = None


class LinkUpdate(_LinkFields):
    version: int = Field(ge=1)
    destination_url: str | None = Field(default=None, min_length=8, max_length=2000)
    label: str | None = Field(default=None, max_length=200)
    status: Literal["active", "archived"] | None = None
    product_id: UUID | None = None
    campaign_id: UUID | None = None
    publication_id: UUID | None = None
    content_id: UUID | None = None
    utm_source: str | None = None
    utm_medium: str | None = None
    utm_campaign: str | None = None
    utm_content: str | None = None
    utm_term: str | None = None

    @model_validator(mode="after")
    def require_a_change(self) -> LinkUpdate:
        changed = self.model_fields_set - {"version"}
        if not changed:
            raise ValueError("at least one field is required")
        for name in ("destination_url", "status"):
            if name in changed and getattr(self, name) is None:
                raise ValueError(f"{name} cannot be null")
        return self


class LinkView(BaseModel):
    id: UUID
    tenant_id: UUID
    workspace_id: UUID
    product_id: UUID | None
    campaign_id: UUID | None
    publication_id: UUID | None
    content_id: UUID | None
    slug: str
    short_url: str
    label: str | None
    destination_url: str
    utm_source: str | None
    utm_medium: str | None
    utm_campaign: str | None
    utm_content: str | None
    utm_term: str | None
    status: str
    version: int
    created_at: datetime
    updated_at: datetime


# --- sites ------------------------------------------------------------------------------------


@router.post("/sites", response_model=SiteView, status_code=status.HTTP_201_CREATED)
async def create_site(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: SiteCreate,
    request: Request,
    response: Response,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> dict[str, Any]:
    with _errors():
        site, replay = await service.create_site(
            session,
            identity,
            tenant_id,
            workspace_id,
            idempotency_key=idempotency_key,
            base_url=_base_url(request),
            **payload.model_dump(),
        )
    if replay:
        response.status_code = status.HTTP_200_OK
    return site


@router.get("/sites", response_model=list[SiteView])
async def list_sites(
    tenant_id: UUID,
    workspace_id: UUID,
    request: Request,
    response: Response,
    identity: Identity,
    session: Session,
    limit: Annotated[int, Query(ge=1, le=200)] = 200,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
) -> list[dict[str, Any]]:
    with _errors():
        page = await service.list_sites(
            session, identity, tenant_id, workspace_id,
            base_url=_base_url(request), limit=limit, cursor=cursor,
        )  # fmt: skip
    set_next_cursor(response, page)
    return page


@router.get("/sites/{site_id}", response_model=SiteView)
async def get_site(
    tenant_id: UUID,
    workspace_id: UUID,
    site_id: UUID,
    request: Request,
    identity: Identity,
    session: Session,
) -> dict[str, Any]:
    with _errors():
        return await service.get_site(
            session, identity, tenant_id, workspace_id, site_id, base_url=_base_url(request)
        )


@router.patch("/sites/{site_id}", response_model=SiteView)
async def update_site(
    tenant_id: UUID,
    workspace_id: UUID,
    site_id: UUID,
    payload: SiteUpdate,
    request: Request,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> dict[str, Any]:
    with _errors():
        site, site_key, _ = await service.update_site(
            session,
            identity,
            tenant_id,
            workspace_id,
            site_id,
            version=payload.version,
            changes=payload.model_dump(exclude_unset=True, exclude={"version"}),
            idempotency_key=idempotency_key,
            base_url=_base_url(request),
        )
    await invalidate_site_cache(get_cache(), site_key)
    return site


@router.delete("/sites/{site_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_site(
    tenant_id: UUID,
    workspace_id: UUID,
    site_id: UUID,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> Response:
    with _errors():
        site_key = await service.delete_site(
            session, identity, tenant_id, workspace_id, site_id, idempotency_key=idempotency_key
        )
    if site_key:
        await invalidate_site_cache(get_cache(), site_key)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/sites/{site_id}/summary")
async def site_summary(
    tenant_id: UUID,
    workspace_id: UUID,
    site_id: UUID,
    identity: Identity,
    session: Session,
    date_from: Annotated[date | None, Query(alias="from")] = None,
    date_to: Annotated[date | None, Query(alias="to")] = None,
) -> dict[str, Any]:
    with _errors():
        return await service.site_summary(
            session, identity, tenant_id, workspace_id, site_id, date_from, date_to
        )


# --- tracked links ----------------------------------------------------------------------------


@router.post("/links", response_model=LinkView, status_code=status.HTTP_201_CREATED)
async def create_link(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: LinkCreate,
    request: Request,
    response: Response,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> dict[str, Any]:
    with _errors():
        link, replay = await service.create_link(
            session,
            identity,
            tenant_id,
            workspace_id,
            fields=payload.model_dump(),
            idempotency_key=idempotency_key,
            base_url=_base_url(request),
        )
    if replay:
        response.status_code = status.HTTP_200_OK
    return link


@router.get("/links", response_model=list[LinkView])
async def list_links(
    tenant_id: UUID,
    workspace_id: UUID,
    request: Request,
    response: Response,
    identity: Identity,
    session: Session,
    status_filter: Annotated[Literal["active", "archived"] | None, Query(alias="status")] = None,
    product_id: UUID | None = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 200,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
) -> list[dict[str, Any]]:
    with _errors():
        page = await service.list_links(
            session,
            identity,
            tenant_id,
            workspace_id,
            base_url=_base_url(request),
            status=status_filter,
            product_id=product_id,
            limit=limit,
            cursor=cursor,
        )
    set_next_cursor(response, page)
    return page


@router.get("/links/{link_id}", response_model=LinkView)
async def get_link(
    tenant_id: UUID,
    workspace_id: UUID,
    link_id: UUID,
    request: Request,
    identity: Identity,
    session: Session,
) -> dict[str, Any]:
    with _errors():
        return await service.get_link(
            session, identity, tenant_id, workspace_id, link_id, base_url=_base_url(request)
        )


@router.patch("/links/{link_id}", response_model=LinkView)
async def update_link(
    tenant_id: UUID,
    workspace_id: UUID,
    link_id: UUID,
    payload: LinkUpdate,
    request: Request,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> dict[str, Any]:
    with _errors():
        link, slug, _ = await service.update_link(
            session,
            identity,
            tenant_id,
            workspace_id,
            link_id,
            version=payload.version,
            changes=payload.model_dump(exclude_unset=True, exclude={"version"}),
            idempotency_key=idempotency_key,
            base_url=_base_url(request),
        )
    await invalidate_link_cache(get_cache(), slug)
    return link


@router.delete("/links/{link_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_link(
    tenant_id: UUID,
    workspace_id: UUID,
    link_id: UUID,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> Response:
    with _errors():
        slug = await service.delete_link(
            session, identity, tenant_id, workspace_id, link_id, idempotency_key=idempotency_key
        )
    if slug:
        await invalidate_link_cache(get_cache(), slug)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/links/{link_id}/stats")
async def link_stats(
    tenant_id: UUID,
    workspace_id: UUID,
    link_id: UUID,
    identity: Identity,
    session: Session,
    date_from: Annotated[date | None, Query(alias="from")] = None,
    date_to: Annotated[date | None, Query(alias="to")] = None,
) -> dict[str, Any]:
    with _errors():
        return await service.link_stats(
            session, identity, tenant_id, workspace_id, link_id, date_from, date_to
        )


# --- insights ---------------------------------------------------------------------------------


@router.get("/insights")
async def insights(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: Session,
    product_id: UUID | None = None,
    since: datetime | None = None,
) -> dict[str, Any]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    now = datetime.now(UTC)
    window_start = since or now - timedelta(days=30)
    if window_start.tzinfo is None:
        window_start = window_start.replace(tzinfo=UTC)
    if window_start > now or window_start < now - timedelta(days=service.MAX_RANGE_DAYS):
        raise HTTPException(422, detail={"code": "invalid_since"})
    return await insight_engine.insight_report(
        session, tenant_id, workspace_id, product_id, window_start
    )
