"""Executive growth summary (read-only): funnel and business metrics from recorded events."""

from datetime import date, datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.analytics import growth
from app.api.deps import Identity
from app.core.database import get_database_session

router = APIRouter(prefix="/tenants/{tenant_id}/workspaces/{workspace_id}/growth", tags=["growth"])
Session = Annotated[AsyncSession, Depends(get_database_session)]


class GrowthMetric(BaseModel):
    key: str
    label: str
    group: Literal["acquisition", "funnel", "revenue", "activity", "ai"]
    status: Literal["ok", "not_tracked", "unavailable"]
    value: float | None
    unit: Literal["count", "usd"]
    source: str
    basis: Literal["period", "snapshot"]
    period_from: date | None
    period_to: date | None
    scope: Literal["product", "workspace"]
    note: str | None
    how_to: str | None
    certain: bool | None


class GrowthRate(BaseModel):
    key: str
    label: str
    numerator_key: str
    denominator_key: str
    status: Literal["ok", "unavailable"]
    value: float | None
    reason: Literal["denominator_zero", "source_not_tracked"] | None
    note: str


class GrowthChannel(BaseModel):
    channel: str
    published: int
    observed: int
    engagement_total: int | None
    engagement_per_post: float | None


class GrowthSummary(BaseModel):
    product_id: UUID | None
    period_from: date
    period_to: date
    generated_at: datetime
    metrics: list[GrowthMetric]
    rates: list[GrowthRate]
    channels: list[GrowthChannel]
    notes: list[str]


@router.get("/summary", response_model=GrowthSummary)
async def growth_summary(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: Session,
    product_id: UUID | None = None,
    date_from: Annotated[date | None, Query(alias="from")] = None,
    date_to: Annotated[date | None, Query(alias="to")] = None,
) -> dict:
    try:
        return await growth.growth_summary(
            session, identity, tenant_id, workspace_id, date_from, date_to, product_id
        )
    except growth.AnalyticsError as exc:
        raise HTTPException(exc.status_code, detail={"code": exc.code}) from exc
