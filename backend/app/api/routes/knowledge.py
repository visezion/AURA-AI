from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import IdempotencyKey, Identity
from app.core.authorization import AuthorizationDeniedError
from app.core.config import Settings, get_settings
from app.core.database import get_database_session
from app.core.entitlements import EntitlementDeniedError, IdempotencyConflictError
from app.core.jobs import InvalidJobError
from app.core.pagination import InvalidCursorError, set_next_cursor
from app.knowledge import service

router = APIRouter(
    prefix="/tenants/{tenant_id}/workspaces/{workspace_id}/products/{product_id}/knowledge",
    tags=["knowledge"],
)
Session = Annotated[AsyncSession, Depends(get_database_session)]
SettingsDep = Annotated[Settings, Depends(get_settings)]


class CrawlOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    max_pages: int | None = Field(default=None, ge=1, le=50)


class SourceCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    kind: Literal["url", "github_repo", "text", "file"]
    uri: str | None = Field(default=None, max_length=2048)
    title: str | None = Field(default=None, max_length=300)
    text: str | None = Field(default=None, max_length=2_000_000)
    object_id: UUID | None = None
    crawl: CrawlOptions | None = None


class SourceAccepted(BaseModel):
    id: UUID
    status: str


class SourceView(BaseModel):
    id: UUID
    kind: str
    uri: str | None
    title: str | None
    status: str
    error_code: str | None
    document_count: int
    chunk_count: int
    last_ingested_at: datetime | None
    version: int


class SearchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str = Field(min_length=1, max_length=1000)
    limit: int = Field(default=8, ge=1, le=25)


class SearchHit(BaseModel):
    chunk_id: UUID
    source_id: UUID
    source_uri: str | None
    title: str | None
    text: str
    score: float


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
    except service.KnowledgeError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from exc
    except InvalidCursorError as exc:
        raise HTTPException(422, detail={"code": "invalid_cursor"}) from exc


@router.post("/sources", response_model=SourceAccepted, status_code=status.HTTP_202_ACCEPTED)
async def create_source(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    payload: SourceCreate,
    identity: Identity,
    session: Session,
    settings: SettingsDep,
    idempotency_key: IdempotencyKey,
) -> SourceAccepted:
    ref = await _guard(
        service.create_source(
            session, identity, tenant_id, workspace_id, product_id,
            settings=settings, kind=payload.kind, uri=payload.uri, title=payload.title,
            inline_text=payload.text, object_id=payload.object_id,
            max_pages=payload.crawl.max_pages if payload.crawl else None,
            idempotency_key=idempotency_key,
        )
    )  # fmt: skip
    return SourceAccepted(id=ref.id, status=ref.status)


@router.get("/sources", response_model=list[SourceView])
async def list_sources(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    identity: Identity,
    session: Session,
    response: Response,
    limit: Annotated[int, Query(ge=1, le=200)] = 200,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
) -> list[dict]:
    page = await _guard(
        service.list_sources(
            session, identity, tenant_id, workspace_id, product_id, limit=limit, cursor=cursor
        )
    )
    set_next_cursor(response, page)
    return page


@router.post(
    "/sources/{source_id}/refresh",
    response_model=SourceAccepted,
    status_code=status.HTTP_202_ACCEPTED,
)
async def refresh_source(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    source_id: UUID,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> SourceAccepted:
    ref = await _guard(
        service.refresh_source(
            session, identity, tenant_id, workspace_id, product_id, source_id,
            idempotency_key=idempotency_key,
        )
    )  # fmt: skip
    return SourceAccepted(id=ref.id, status=ref.status)


@router.delete("/sources/{source_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_source(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    source_id: UUID,
    identity: Identity,
    session: Session,
    idempotency_key: Annotated[
        str | None, Header(alias="Idempotency-Key", min_length=1, max_length=120)
    ] = None,
) -> Response:
    await _guard(
        service.delete_source(
            session, identity, tenant_id, workspace_id, product_id, source_id,
            idempotency_key=(idempotency_key or f"delete:{source_id}").strip(),
        )
    )  # fmt: skip
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/search", response_model=list[SearchHit])
async def search_knowledge(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    payload: SearchRequest,
    identity: Identity,
    session: Session,
) -> list[SearchHit]:
    chunks = await _guard(
        service.search(
            session, identity, tenant_id, workspace_id, product_id, payload.query, payload.limit
        )
    )
    return [
        SearchHit(
            chunk_id=c.chunk_id, source_id=c.source_id, source_uri=c.source_uri,
            title=c.title, text=c.text, score=c.score,
        )
        for c in chunks
    ]  # fmt: skip
