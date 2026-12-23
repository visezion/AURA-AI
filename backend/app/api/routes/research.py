from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

import app.research.jobs  # noqa: F401 - registers the research.run handler
from app.api.deps import IdempotencyKey, Identity
from app.core.authorization import AuthorizationDeniedError
from app.core.database import get_database_session
from app.core.entitlements import EntitlementDeniedError, IdempotencyConflictError
from app.core.jobs import InvalidJobError
from app.core.pagination import InvalidCursorError, set_next_cursor
from app.research import service

router = APIRouter(
    prefix="/tenants/{tenant_id}/workspaces/{workspace_id}/products/{product_id}",
    tags=["research"],
)
Session = Annotated[AsyncSession, Depends(get_database_session)]
Kind = Literal["market", "audience", "competitor", "seo"]


class CompetitorCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=200)
    website: str = Field(min_length=1, max_length=2048)
    notes: str | None = Field(default=None, max_length=2000)


class CompetitorUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str | None = Field(default=None, min_length=1, max_length=200)
    website: str | None = Field(default=None, min_length=1, max_length=2048)
    notes: str | None = Field(default=None, max_length=2000)
    status: Literal["active", "archived"] | None = None


class CompetitorView(BaseModel):
    id: UUID
    name: str
    website: str
    notes: str | None
    source: str
    status: str
    created_at: datetime
    updated_at: datetime


class RunCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    kind: Kind
    focus: str | None = Field(default=None, max_length=500)


class RunAccepted(BaseModel):
    run_id: UUID


class RunView(BaseModel):
    id: UUID
    kind: str
    status: str
    focus: str | None
    agent_run_id: UUID
    error_code: str | None
    findings_count: int
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None


class SourceView(BaseModel):
    url: str
    title: str | None
    retrieved_at: datetime
    quote: str | None


class FindingView(BaseModel):
    id: UUID
    run_id: UUID
    kind: str
    title: str
    summary: str
    details: dict[str, Any]
    confidence: str
    inferred_from_product_knowledge: bool
    created_at: datetime
    sources: list[SourceView]


class KeywordView(BaseModel):
    id: UUID
    run_id: UUID
    keyword: str
    intent: str
    rationale: str
    source_urls: list[str]
    search_volume: int | None  # always null unless a real data source supplies it
    created_at: datetime


async def _guard(awaitable):
    try:
        return await awaitable
    except AuthorizationDeniedError as exc:
        raise HTTPException(403, detail={"code": "access_denied"}) from exc
    except EntitlementDeniedError as exc:
        raise HTTPException(403, detail={"code": exc.code}) from exc
    except IdempotencyConflictError as exc:
        raise HTTPException(409, detail={"code": "idempotency_conflict"}) from exc
    except InvalidJobError as exc:
        raise HTTPException(422, detail={"code": "invalid_job"}) from exc
    except service.ResearchError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from exc
    except InvalidCursorError as exc:
        raise HTTPException(422, detail={"code": "invalid_cursor"}) from exc


# ---------------------------------------------------------------------------- competitors
@router.post("/competitors", response_model=CompetitorView, status_code=status.HTTP_201_CREATED)
async def create_competitor(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    payload: CompetitorCreate,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> dict[str, Any]:
    return await _guard(
        service.create_competitor(
            session, identity, tenant_id, workspace_id, product_id, name=payload.name,
            website=payload.website, notes=payload.notes, idempotency_key=idempotency_key,
        )
    )  # fmt: skip


@router.get("/competitors", response_model=list[CompetitorView])
async def list_competitors(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    identity: Identity,
    session: Session,
    status_filter: Annotated[
        Literal["active", "suggested", "archived"] | None, Query(alias="status")
    ] = None,
) -> list[dict[str, Any]]:
    return await _guard(
        service.list_competitors(
            session, identity, tenant_id, workspace_id, product_id, status=status_filter
        )
    )


@router.get("/competitors/{competitor_id}", response_model=CompetitorView)
async def get_competitor(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    competitor_id: UUID,
    identity: Identity,
    session: Session,
) -> dict[str, Any]:
    return await _guard(
        service.get_competitor(
            session, identity, tenant_id, workspace_id, product_id, competitor_id
        )
    )


@router.patch("/competitors/{competitor_id}", response_model=CompetitorView)
async def update_competitor(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    competitor_id: UUID,
    payload: CompetitorUpdate,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> dict[str, Any]:
    return await _guard(
        service.update_competitor(
            session, identity, tenant_id, workspace_id, product_id, competitor_id,
            changes={
                k: v
                for k, v in payload.model_dump(exclude_unset=True).items()
                if v is not None or k == "notes"
            },
            idempotency_key=idempotency_key,
        )
    )  # fmt: skip


@router.delete("/competitors/{competitor_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_competitor(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    competitor_id: UUID,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> Response:
    await _guard(
        service.delete_competitor(
            session, identity, tenant_id, workspace_id, product_id, competitor_id,
            idempotency_key=idempotency_key,
        )
    )  # fmt: skip
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ------------------------------------------------------------------------------------ runs
@router.post("/research/runs", response_model=RunAccepted, status_code=status.HTTP_202_ACCEPTED)
async def create_run(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    payload: RunCreate,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> RunAccepted:
    run_id = await _guard(
        service.create_run(
            session, identity, tenant_id, workspace_id, product_id, kind=payload.kind,
            focus=payload.focus, idempotency_key=idempotency_key,
        )
    )  # fmt: skip
    return RunAccepted(run_id=run_id)


@router.get("/research/runs", response_model=list[RunView])
async def list_runs(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    identity: Identity,
    session: Session,
    response: Response,
    kind: Kind | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
) -> list[dict[str, Any]]:
    page = await _guard(
        service.list_runs(
            session, identity, tenant_id, workspace_id, product_id,
            kind=kind, limit=limit, cursor=cursor,
        )
    )  # fmt: skip
    set_next_cursor(response, page)
    return page


@router.get("/research/runs/{run_id}", response_model=RunView)
async def get_run(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    run_id: UUID,
    identity: Identity,
    session: Session,
) -> dict[str, Any]:
    return await _guard(
        service.get_run(session, identity, tenant_id, workspace_id, product_id, run_id)
    )


# ------------------------------------------------------------------------ findings, keywords
@router.get("/research/findings", response_model=list[FindingView])
async def list_findings(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    identity: Identity,
    session: Session,
    kind: Kind | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> list[dict[str, Any]]:
    return await _guard(
        service.list_findings(
            session, identity, tenant_id, workspace_id, product_id, kind=kind, limit=limit
        )
    )


@router.delete("/research/findings/{finding_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_finding(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    finding_id: UUID,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> Response:
    await _guard(
        service.delete_finding(
            session, identity, tenant_id, workspace_id, product_id, finding_id,
            idempotency_key=idempotency_key,
        )
    )  # fmt: skip
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/research/keywords", response_model=list[KeywordView])
async def list_keywords(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    identity: Identity,
    session: Session,
    intent: Literal["informational", "commercial", "navigational", "transactional"] | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 100,
) -> list[dict[str, Any]]:
    return await _guard(
        service.list_keywords(
            session, identity, tenant_id, workspace_id, product_id, intent=intent, limit=limit
        )
    )
