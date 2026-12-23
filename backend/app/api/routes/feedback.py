"""In-app feedback and issue reports: tenant routes and platform-admin metadata routes."""

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response, status
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from app.admin.deps import require_platform_admin
from app.admin.service import AdminContext
from app.api.deps import IdempotencyKey, Identity
from app.core.config import Settings, get_settings
from app.core.database import get_database_session
from app.feedback import service

router = APIRouter(prefix="/tenants/{tenant_id}/feedback", tags=["feedback"])
admin_router = APIRouter(prefix="/admin", tags=["platform-admin"])
Session = Annotated[AsyncSession, Depends(get_database_session)]
Reader = Annotated[AdminContext, Depends(require_platform_admin("readonly"))]
Support = Annotated[AdminContext, Depends(require_platform_admin("support"))]
Kind = Literal["feedback", "bug", "feature_request"]
Severity = Literal["low", "medium", "high", "critical"]
Status = Literal["new", "triaged", "resolved"]


class FeedbackCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    type: Kind
    message: str = Field(min_length=1, max_length=4000)
    page_url: str | None = Field(default=None, max_length=500)
    severity: Severity | None = None

    @field_validator("page_url")
    @classmethod
    def _page_url(cls, value: str | None) -> str | None:
        if not value:
            return None
        if not (value.startswith("/") or value.startswith(("http://", "https://"))):
            raise ValueError("page_url must be a path or an http(s) address")
        return value


class FeedbackView(BaseModel):
    id: UUID
    type: Kind
    severity: Severity | None
    message: str
    page_url: str | None
    status: Status
    submitted_by_user_id: UUID | None
    status_changed_at: datetime | None
    created_at: datetime


class StatusChange(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal["triaged", "resolved"]


@router.post("", response_model=FeedbackView, status_code=status.HTTP_201_CREATED)
async def create_feedback(
    tenant_id: UUID,
    payload: FeedbackCreate,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
    response: Response,
    settings: Annotated[Settings, Depends(get_settings)],
) -> object:
    row, replay = await service.create_report(
        session,
        settings,
        identity,
        tenant_id,
        kind=payload.type,
        message=payload.message,
        page_url=payload.page_url,
        severity=payload.severity,
        key=key,
    )
    if replay:
        response.status_code = status.HTTP_200_OK
    return row


@router.get("", response_model=list[FeedbackView])
async def list_feedback(
    tenant_id: UUID,
    identity: Identity,
    session: Session,
    status_filter: Annotated[Status | None, Query(alias="status")] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0, le=100000)] = 0,
) -> list:
    return await service.list_reports(
        session, identity, tenant_id, status=status_filter, limit=limit, offset=offset
    )


@router.post("/{feedback_id}/status", response_model=FeedbackView)
async def change_status(
    tenant_id: UUID,
    feedback_id: UUID,
    payload: StatusChange,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> object:
    return await service.set_status(session, identity, tenant_id, feedback_id, payload.status, key)


# --- platform admin: metadata only, content needs an approved support-access grant ----------


class FeedbackMeta(BaseModel):
    id: UUID
    tenant_id: UUID
    tenant_name: str
    kind: Kind
    severity: Severity | None
    status: Status
    message_length: int
    created_at: datetime
    status_changed_at: datetime | None


class FeedbackMetaPage(BaseModel):
    items: list[FeedbackMeta]
    total: int
    limit: int
    offset: int


class AdminStatusChange(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    status: Literal["triaged", "resolved"]
    reason: str = Field(min_length=3, max_length=500)


class FeedbackStatusResult(BaseModel):
    applied: bool
    idempotent_replay: bool


@admin_router.get("/feedback", response_model=FeedbackMetaPage)
async def admin_list_feedback(
    admin: Reader,
    session: Session,
    tenant_id: UUID | None = None,
    status_filter: Annotated[Status | None, Query(alias="status")] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0, le=100000)] = 0,
) -> FeedbackMetaPage:
    rows = await service.admin_list(
        session, admin, tenant_id=tenant_id, status=status_filter, limit=limit, offset=offset
    )
    return FeedbackMetaPage(
        items=[FeedbackMeta.model_validate(r, from_attributes=True) for r in rows],
        total=rows[0].total_count if rows else 0,
        limit=limit,
        offset=offset,
    )


@admin_router.post("/feedback/{feedback_id}/status", response_model=FeedbackStatusResult)
async def admin_change_status(
    feedback_id: UUID,
    payload: AdminStatusChange,
    admin: Support,
    session: Session,
    key: IdempotencyKey,
) -> FeedbackStatusResult:
    applied = await service.admin_set_status(
        session, admin, feedback_id, payload.status, payload.reason, key
    )
    return FeedbackStatusResult(applied=applied, idempotent_replay=not applied)


@admin_router.get("/tenants/{tenant_id}/feedback/{feedback_id}", response_model=FeedbackView)
async def admin_read_feedback(
    tenant_id: UUID, feedback_id: UUID, admin: Support, session: Session
) -> object:
    """Message content; 403 ``support_access_required`` without an active grant."""
    return await service.admin_read_content(session, admin, tenant_id, feedback_id)
