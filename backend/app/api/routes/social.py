"""Social engagement inbox: list, triage, sync trigger and reply drafts (no direct posting)."""

from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import IdempotencyKey, Identity
from app.api.routes.publishing import DepsDep
from app.content.service import ContentError
from app.core.authorization import AuthorizationDeniedError
from app.core.database import get_database_session
from app.core.pagination import InvalidCursorError, set_next_cursor
from app.core.secrets import SecretStoreError
from app.publishing import social
from app.publishing.service import PublishingError

router = APIRouter(prefix="/tenants/{tenant_id}/workspaces/{workspace_id}/social", tags=["social"])
SessionDep = Annotated[AsyncSession, Depends(get_database_session)]


async def _guard(awaitable):
    try:
        return await awaitable
    except AuthorizationDeniedError as exc:
        raise HTTPException(403, detail={"code": "access_denied"}) from exc
    except (PublishingError, ContentError) as exc:
        headers = {"Retry-After": "30"} if exc.status == 429 else None
        raise HTTPException(exc.status, detail={"code": exc.code}, headers=headers) from exc
    except SecretStoreError as exc:
        raise HTTPException(503, detail={"code": "secret_store_unavailable"}) from exc
    except InvalidCursorError as exc:
        raise HTTPException(422, detail={"code": "invalid_cursor"}) from exc


class StatusBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal["new", "handled", "archived"]
    expected_version: int = Field(ge=1)


class ReplyDraftBody(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    product_id: UUID
    body: str | None = Field(default=None, max_length=1000)


@router.get("/summary", response_model=social.SocialSummary)
async def get_summary(
    tenant_id: UUID, workspace_id: UUID, identity: Identity, session: SessionDep
) -> social.SocialSummary:
    return await _guard(social.summary(session, identity, tenant_id, workspace_id))


@router.get("/inbox", response_model=list[social.EngagementView])
async def list_inbox(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: SessionDep,
    response: Response,
    status: Literal["new", "handled", "archived"] | None = None,
    channel_id: UUID | None = None,
    kind: Literal["mention", "reply", "quote", "like", "repost", "follow"] | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
) -> list[social.EngagementView]:
    page = await _guard(
        social.list_inbox(
            session,
            identity,
            tenant_id,
            workspace_id,
            status=status,
            channel_id=channel_id,
            kind=kind,
            limit=limit,
            cursor=cursor,
        )  # fmt: skip
    )
    set_next_cursor(response, page)
    return page


@router.post("/inbox/sync", response_model=social.SyncRequested, status_code=202)
async def sync_inbox(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: SessionDep,
    deps: DepsDep,
    idempotency_key: IdempotencyKey,
) -> social.SyncRequested:
    return await _guard(
        social.request_sync(session, deps, identity, tenant_id, workspace_id, idempotency_key)
    )


@router.post("/inbox/{engagement_id}/status", response_model=social.EngagementView)
async def set_status(
    tenant_id: UUID,
    workspace_id: UUID,
    engagement_id: UUID,
    payload: StatusBody,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> social.EngagementView:
    return await _guard(
        social.set_status(
            session,
            identity,
            tenant_id,
            workspace_id,
            engagement_id,
            payload.status,
            payload.expected_version,
            idempotency_key,
        )  # fmt: skip
    )


@router.post(
    "/inbox/{engagement_id}/reply-draft", response_model=social.ReplyDraft, status_code=201
)
async def create_reply_draft(
    tenant_id: UUID,
    workspace_id: UUID,
    engagement_id: UUID,
    payload: ReplyDraftBody,
    response: Response,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> social.ReplyDraft:
    result = await _guard(
        social.reply_draft(
            session,
            identity,
            tenant_id,
            workspace_id,
            engagement_id,
            payload.product_id,
            payload.body,
            idempotency_key,
        )  # fmt: skip
    )
    if not result.created:
        response.status_code = 200
    return result
