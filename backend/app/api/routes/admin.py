"""Platform administration API. Operational metadata only; never tenant content."""

from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.admin import service, support_access
from app.admin.deps import require_platform_admin
from app.admin.service import AdminContext
from app.api.deps import IdempotencyKey, Identity
from app.core.config import Settings, get_settings
from app.core.database import get_database_session
from app.core.lifecycle import LifecycleError
from app.models import StopCapability

router = APIRouter(prefix="/admin", tags=["platform-admin"])
tenant_router = APIRouter(tags=["support-access"])
Session = Annotated[AsyncSession, Depends(get_database_session)]
Reader = Annotated[AdminContext, Depends(require_platform_admin("readonly"))]
Support = Annotated[AdminContext, Depends(require_platform_admin("support"))]
SuperAdmin = Annotated[AdminContext, Depends(require_platform_admin("super_admin"))]


class Reason(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    reason: str = Field(min_length=3, max_length=500)


class MutationResult(BaseModel):
    applied: bool
    idempotent_replay: bool


def _result(applied: bool) -> MutationResult:
    return MutationResult(applied=applied, idempotent_replay=not applied)


# --- tenants -------------------------------------------------------------------------------


class TenantSummary(BaseModel):
    tenant_id: UUID
    slug: str
    name: str
    status: str
    plan_code: str | None
    subscription_status: str | None
    period_end: datetime | None
    workspace_count: int
    member_count: int
    created_at: datetime


class TenantPage(BaseModel):
    items: list[TenantSummary]
    total: int
    limit: int
    offset: int


@router.get("/tenants", response_model=TenantPage)
async def list_tenants(
    admin: Reader,
    session: Session,
    query: Annotated[str | None, Query(max_length=100)] = None,
    status: Literal["active", "suspended", "archived"] | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0, le=100000)] = 0,
) -> TenantPage:
    rows = await service.list_tenants(
        session, admin, query=query, status=status, limit=limit, offset=offset
    )
    return TenantPage(
        items=[TenantSummary.model_validate(r, from_attributes=True) for r in rows],
        total=rows[0].total_count if rows else 0,
        limit=limit,
        offset=offset,
    )


@router.get("/tenants/{tenant_id}", response_model=TenantSummary)
async def get_tenant(tenant_id: UUID, admin: Reader, session: Session) -> TenantSummary:
    rows = await service.list_tenants(
        session, admin, query=None, status=None, limit=1, offset=0, tenant_id=tenant_id
    )
    if not rows:
        raise LifecycleError("tenant_not_found", 404)
    return TenantSummary.model_validate(rows[0], from_attributes=True)


@router.post("/tenants/{tenant_id}/suspend", response_model=MutationResult)
async def suspend_tenant(
    tenant_id: UUID, payload: Reason, admin: Support, session: Session, key: IdempotencyKey
) -> MutationResult:
    return _result(
        await service.set_tenant_status(session, admin, tenant_id, "suspended", payload.reason, key)
    )


@router.post("/tenants/{tenant_id}/reactivate", response_model=MutationResult)
async def reactivate_tenant(
    tenant_id: UUID, payload: Reason, admin: Support, session: Session, key: IdempotencyKey
) -> MutationResult:
    return _result(
        await service.set_tenant_status(session, admin, tenant_id, "active", payload.reason, key)
    )


class PlanOverride(Reason):
    plan_code: str = Field(min_length=1, max_length=80, pattern=r"^[a-z0-9][a-z0-9_-]*$")


@router.put("/tenants/{tenant_id}/plan", response_model=MutationResult)
async def override_plan(
    tenant_id: UUID, payload: PlanOverride, admin: SuperAdmin, session: Session, key: IdempotencyKey
) -> MutationResult:
    return _result(
        await service.set_tenant_plan(
            session, admin, tenant_id, payload.plan_code, payload.reason, key
        )
    )


class UserSummary(BaseModel):
    user_id: UUID
    email: str
    display_name: str
    status: str
    tenant_count: int
    created_at: datetime


class UserPage(BaseModel):
    items: list[UserSummary]
    total: int
    limit: int
    offset: int


@router.get("/users", response_model=UserPage)
async def list_users(
    admin: Reader,
    session: Session,
    query: Annotated[str | None, Query(max_length=100)] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0, le=100000)] = 0,
) -> UserPage:
    rows = await service.list_users(
        session, admin, query=query, limit=limit, offset=offset, key=str(uuid4())
    )
    return UserPage(
        items=[UserSummary.model_validate(r, from_attributes=True) for r in rows],
        total=rows[0].total_count if rows else 0,
        limit=limit,
        offset=offset,
    )


# --- feature flags and emergency stops -----------------------------------------------------


class FlagView(BaseModel):
    key: str
    enabled: bool
    source: Literal["database", "default"]
    updated_at: datetime | None


class FlagUpdate(Reason):
    enabled: bool


@router.get("/feature-flags", response_model=list[FlagView])
async def list_flags(
    admin: Reader, session: Session, settings: Annotated[Settings, Depends(get_settings)]
) -> list[dict]:
    return await service.list_flags(session, admin, settings)


@router.put("/feature-flags/{key}", response_model=MutationResult)
async def set_flag(
    key: str, payload: FlagUpdate, admin: SuperAdmin, session: Session, idem: IdempotencyKey
) -> MutationResult:
    return _result(
        await service.set_flag(session, admin, key, payload.enabled, payload.reason, idem)
    )


class StopView(BaseModel):
    id: UUID
    capability: str
    reason: str
    engaged_at: datetime


class StopRequest(Reason):
    capability: StopCapability = StopCapability.ALL


@router.get("/emergency-stop", response_model=list[StopView])
async def list_stops(admin: Reader, session: Session) -> list:
    return await service.list_stops(session, admin)


@router.post("/emergency-stop", response_model=MutationResult)
async def engage_stop(
    payload: StopRequest, admin: SuperAdmin, session: Session, key: IdempotencyKey
) -> MutationResult:
    return _result(
        await service.engage_stop(session, admin, payload.capability, payload.reason, key)
    )


@router.post("/emergency-stop/release", response_model=MutationResult)
async def release_stop(
    payload: StopRequest, admin: SuperAdmin, session: Session, key: IdempotencyKey
) -> MutationResult:
    return _result(
        await service.release_stop(session, admin, payload.capability, payload.reason, key)
    )


# --- health, jobs ---------------------------------------------------------------------------


class QueueHealth(BaseModel):
    queued: int
    running: int
    failed: int
    oldest_queued_seconds: int


class SystemHealth(BaseModel):
    database: Literal["up", "down"]
    valkey: Literal["up", "down"]
    queue: QueueHealth
    dead_letters: int
    worker_heartbeat_at: str | None


@router.get("/system/health", response_model=SystemHealth)
async def system_health(admin: Reader, session: Session) -> dict:
    return await service.system_health(session, admin)


class BusinessSummary(BaseModel):
    organizations_total: int
    organizations_active: int
    organizations_suspended: int
    organizations_created_in_period: int
    workspaces_total: int
    members_total: int
    members_joined_in_period: int
    subscriptions_trial: int
    subscriptions_active: int
    subscriptions_grace: int
    subscriptions_suspended: int
    subscriptions_expired: int
    subscriptions_with_provider: int
    period_from: datetime
    period_to: datetime
    not_tracked: list[str]


@router.get("/business-summary", response_model=BusinessSummary)
async def business_summary(
    admin: Reader, session: Session, days: Annotated[int, Query(ge=1, le=365)] = 30
) -> dict:
    now = datetime.now(UTC)
    since = now - timedelta(days=days)
    data = await service.business_summary(session, admin, since)
    return {
        **data,
        "period_from": since,
        "period_to": now,
        # Honest gaps: no table records these today.
        "not_tracked": ["beta_requests", "revenue", "organization_activity"],
    }


class DeadLetter(BaseModel):
    job_id: UUID
    tenant_id: UUID
    workspace_id: UUID
    job_type: str
    attempts: int
    last_error_code: str | None
    finished_at: datetime | None


@router.get("/jobs/dead-letter", response_model=list[DeadLetter])
async def dead_letters(
    admin: Reader, session: Session, limit: Annotated[int, Query(ge=1, le=200)] = 50
) -> list:
    return await service.list_dead_letters(session, admin, limit)


@router.post("/jobs/{job_id}/retry", response_model=MutationResult)
async def retry_job(
    job_id: UUID, admin: Support, session: Session, key: IdempotencyKey
) -> MutationResult:
    return _result(await service.retry_job(session, admin, job_id, key))


# --- announcements and audit ----------------------------------------------------------------


class AnnouncementIn(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    title: str = Field(min_length=1, max_length=160)
    body: str = Field(min_length=1, max_length=2000)
    severity: Literal["info", "warning", "critical"] = "info"
    starts_at: datetime | None = None
    ends_at: datetime | None = None


class AnnouncementView(BaseModel):
    id: UUID
    title: str
    body: str
    severity: str
    starts_at: datetime
    ends_at: datetime | None
    created_at: datetime | None = None


class AnnouncementCreated(BaseModel):
    id: UUID
    idempotent_replay: bool


@router.get("/announcements", response_model=list[AnnouncementView])
async def list_announcements(admin: Reader, session: Session) -> list:
    return await service.list_announcements(session, admin)


@router.post("/announcements", response_model=AnnouncementCreated, status_code=201)
async def create_announcement(
    payload: AnnouncementIn, admin: SuperAdmin, session: Session, key: IdempotencyKey
) -> AnnouncementCreated:
    if payload.ends_at and payload.starts_at and payload.ends_at <= payload.starts_at:
        raise LifecycleError("invalid_announcement_window", 422)
    announcement_id, applied = await service.create_announcement(
        session, admin, **payload.model_dump(), key=key
    )
    return AnnouncementCreated(id=announcement_id, idempotent_replay=not applied)


class AuditView(BaseModel):
    id: UUID
    actor_user_id: UUID | None
    actor_role: str
    action: str
    target_tenant_id: UUID | None
    resource_type: str
    resource_id: str | None
    reason: str | None
    created_at: datetime


@router.get("/audit", response_model=list[AuditView])
async def list_audit(
    admin: Reader, session: Session, limit: Annotated[int, Query(ge=1, le=500)] = 100
) -> list:
    return await service.list_audit(session, admin, limit)


# --- support access (admin side) ------------------------------------------------------------


class SupportAccessRequest(Reason):
    duration_minutes: int = Field(default=60, ge=5, le=480)


@router.post(
    "/tenants/{tenant_id}/support-access",
    response_model=support_access.SupportGrant,
    status_code=201,
)
async def request_support_access(
    tenant_id: UUID,
    payload: SupportAccessRequest,
    admin: Support,
    session: Session,
    key: IdempotencyKey,
) -> support_access.SupportGrant:
    return await support_access.request_access(
        session, admin, tenant_id, payload.reason, payload.duration_minutes, key
    )


@router.post(
    "/tenants/{tenant_id}/support-access/{grant_id}/revoke",
    response_model=support_access.SupportGrant,
)
async def revoke_support_access_admin(
    tenant_id: UUID, grant_id: UUID, admin: Support, session: Session, key: IdempotencyKey
) -> support_access.SupportGrant:
    return await support_access.admin_revoke(session, admin, tenant_id, grant_id, key)


# --- support access (tenant owner side) -----------------------------------------------------


@tenant_router.get(
    "/tenants/{tenant_id}/support-access", response_model=list[support_access.SupportGrant]
)
async def list_support_access(
    tenant_id: UUID, identity: Identity, session: Session
) -> list[support_access.SupportGrant]:
    return await support_access.list_for_tenant(session, identity, tenant_id)


@tenant_router.post(
    "/tenants/{tenant_id}/support-access/{grant_id}/{decision}",
    response_model=support_access.SupportGrant,
)
async def decide_support_access(
    tenant_id: UUID,
    grant_id: UUID,
    decision: Literal["approve", "decline", "revoke"],
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> support_access.SupportGrant:
    return await support_access.owner_decide(session, identity, tenant_id, grant_id, decision, key)
