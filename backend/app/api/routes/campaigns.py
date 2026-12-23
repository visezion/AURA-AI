"""Campaign API: CRUD, plan, automation policy, strategy runs and performance."""

from datetime import date, datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

import app.agents.jobs  # noqa: F401 - registers the agent.run handler
from app.api.deps import IdempotencyKey, Identity
from app.campaigns import automation, service
from app.core.authorization import AuthorizationDeniedError
from app.core.database import get_database_session
from app.core.entitlements import IdempotencyConflictError
from app.core.pagination import InvalidCursorError, set_next_cursor

router = APIRouter(prefix="/tenants/{tenant_id}/workspaces/{workspace_id}", tags=["campaigns"])
SessionDep = Annotated[AsyncSession, Depends(get_database_session)]

Objective = Literal["awareness", "traffic", "signups", "engagement", "launch"]
Channel = Literal["mastodon", "bluesky", "blog", "email", "generic"]
Status = Literal["draft", "active", "paused", "completed", "archived"]
Metric = Literal["likes", "reposts", "replies"]


class CampaignCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    product_id: UUID
    name: str = Field(min_length=1, max_length=160)
    objective: Objective
    start_date: date
    end_date: date | None = None
    channels: list[Channel] = Field(min_length=1, max_length=5)
    cadence: dict[Channel, int] = Field(default_factory=dict)  # posts per week (1-21)
    audience_notes: str | None = Field(default=None, max_length=2000)
    key_messages: list[str] = Field(default_factory=list, max_length=8)
    success_metrics: dict[Metric, int] = Field(default_factory=dict)
    cycle_interval_minutes: int = Field(default=60, ge=5, le=1440)


class CampaignPatch(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    version: int = Field(ge=1)
    name: str | None = Field(default=None, min_length=1, max_length=160)
    objective: Objective | None = None
    start_date: date | None = None
    end_date: date | None = None
    channels: list[Channel] | None = Field(default=None, min_length=1, max_length=5)
    cadence: dict[Channel, int] | None = None
    audience_notes: str | None = Field(default=None, max_length=2000)
    key_messages: list[str] | None = Field(default=None, max_length=8)
    success_metrics: dict[Metric, int] | None = None


class VersionBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: int | None = Field(default=None, ge=1)


class SlotPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["skip", "reschedule"]
    version: int = Field(ge=1)
    planned_at: datetime | None = None


class AutomationBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    autonomy_level: Literal["manual", "assisted", "autopilot"]
    daily_cap_per_channel: int = Field(ge=0, le=20)
    allowed_channels: list[Channel] = Field(default_factory=list, max_length=5)
    version: int = Field(ge=1)


class AutomationCycleView(BaseModel):
    id: UUID
    campaign_id: UUID
    campaign_name: str
    cycle_key: str
    outcome: Literal["completed", "skipped", "failed", "paused"]
    summary: dict
    reasoning: list
    created_at: datetime


async def _guard(awaitable):
    try:
        return await awaitable
    except AuthorizationDeniedError as exc:
        raise HTTPException(403, detail={"code": "access_denied"}) from exc
    except service.CampaignError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from exc
    except IdempotencyConflictError as exc:
        raise HTTPException(409, detail={"code": "idempotency_conflict"}) from exc
    except InvalidCursorError as exc:
        raise HTTPException(422, detail={"code": "invalid_cursor"}) from exc


@router.get("/campaigns")
async def list_campaigns(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: SessionDep,
    status: Status | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
) -> dict:
    page = await _guard(
        service.list_campaigns(
            session, identity, tenant_id, workspace_id, status=status, limit=limit, cursor=cursor
        )
    )
    return {"items": list(page), "next_cursor": page.next_cursor}


@router.post("/campaigns", status_code=201)
async def create_campaign(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: CampaignCreate,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict:
    return await _guard(
        service.create_campaign(
            session, identity, tenant_id, workspace_id, payload.model_dump(), idempotency_key
        )
    )


@router.get("/campaigns/{campaign_id}")
async def get_campaign(
    tenant_id: UUID, workspace_id: UUID, campaign_id: UUID, identity: Identity, session: SessionDep
) -> dict:
    return await _guard(
        service.get_campaign(session, identity, tenant_id, workspace_id, campaign_id)
    )


@router.patch("/campaigns/{campaign_id}")
async def patch_campaign(
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    payload: CampaignPatch,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict:
    changes = payload.model_dump(exclude_unset=True, exclude={"version"})
    return await _guard(
        service.update_campaign(
            session,
            identity,
            tenant_id,
            workspace_id,
            campaign_id,
            changes,
            payload.version,
            idempotency_key,
        )
    )


def _transition_route(name: str, function):
    async def endpoint(
        tenant_id: UUID,
        workspace_id: UUID,
        campaign_id: UUID,
        identity: Identity,
        session: SessionDep,
        idempotency_key: IdempotencyKey,
        payload: VersionBody | None = None,
    ) -> dict:
        version = payload.version if payload else None
        return await _guard(
            function(
                session, identity, tenant_id, workspace_id, campaign_id, version, idempotency_key
            )
        )

    endpoint.__name__ = f"{name}_campaign"
    router.post(f"/campaigns/{{campaign_id}}/{name}")(endpoint)


_transition_route("activate", service.activate_campaign)
_transition_route("pause", service.pause_campaign)
_transition_route("archive", service.archive_campaign)


@router.post("/campaigns/{campaign_id}/strategy", status_code=202)
async def request_strategy(
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict[str, UUID]:
    run_id = await _guard(
        service.request_strategy(
            session, identity, tenant_id, workspace_id, campaign_id, idempotency_key
        )
    )
    return {"run_id": run_id}


@router.get("/campaigns/{campaign_id}/plan")
async def get_plan(
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    identity: Identity,
    session: SessionDep,
    from_: Annotated[datetime | None, Query(alias="from")] = None,
    to: datetime | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 500,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
) -> dict:
    page = await _guard(
        service.list_plan(
            session, identity, tenant_id, workspace_id, campaign_id, from_, to,
            limit=limit, cursor=cursor,
        )
    )  # fmt: skip
    return {"items": list(page), "next_cursor": page.next_cursor}


@router.patch("/campaigns/{campaign_id}/plan/{slot_id}")
async def patch_slot(
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    slot_id: UUID,
    payload: SlotPatch,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict:
    return await _guard(
        service.update_slot(
            session,
            identity,
            tenant_id,
            workspace_id,
            campaign_id,
            slot_id,
            action=payload.action,
            planned_at=payload.planned_at,
            version=payload.version,
            key=idempotency_key,
        )  # fmt: skip
    )


@router.put("/campaigns/{campaign_id}/automation")
async def put_automation(
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    payload: AutomationBody,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict:
    return await _guard(
        service.set_automation(
            session,
            identity,
            tenant_id,
            workspace_id,
            campaign_id,
            payload.model_dump(),
            idempotency_key,
        )
    )


@router.get("/campaigns/{campaign_id}/performance")
async def get_performance(
    tenant_id: UUID, workspace_id: UUID, campaign_id: UUID, identity: Identity, session: SessionDep
) -> dict:
    return await _guard(
        service.get_performance(session, identity, tenant_id, workspace_id, campaign_id)
    )


@router.get("/automation/cycles", response_model=list[AutomationCycleView])
async def list_automation_cycles(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: SessionDep,
    response: Response,
    campaign_id: UUID | None = None,
    outcome: Annotated[Literal["completed", "skipped", "failed", "paused"] | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
) -> list[dict]:
    page = await _guard(
        automation.list_cycles(
            session, identity, tenant_id, workspace_id, campaign_id=campaign_id,
            outcome=outcome, limit=limit, cursor=cursor,
        )
    )  # fmt: skip
    set_next_cursor(response, page)
    return page
