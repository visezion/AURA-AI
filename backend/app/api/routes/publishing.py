"""Channel connections and publications (AURA-023). Secrets are never returned."""

from collections.abc import AsyncIterator
from datetime import datetime
from typing import Annotated
from urllib.parse import urlencode
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, ConfigDict, Field, SecretStr
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import IdempotencyKey, Identity
from app.core.authorization import AuthorizationDeniedError
from app.core.cache import get_cache
from app.core.config import get_settings
from app.core.database import get_database_session
from app.core.secrets import SecretStore, SecretStoreError
from app.knowledge.safefetch import build_guarded_client
from app.publishing import service
from app.publishing.service import PublishingDeps, PublishingError

router = APIRouter(tags=["publishing"])

SessionDep = Annotated[AsyncSession, Depends(get_database_session)]
WORKSPACE = "/tenants/{tenant_id}/workspaces/{workspace_id}"


async def get_publishing_deps() -> AsyncIterator[PublishingDeps]:
    async with build_guarded_client(30.0) as http:
        yield PublishingDeps(
            store=SecretStore(), http=http, redis=get_cache(), settings=get_settings()
        )


DepsDep = Annotated[PublishingDeps, Depends(get_publishing_deps)]


async def _guard(awaitable):
    try:
        return await awaitable
    except AuthorizationDeniedError as exc:
        raise HTTPException(403, detail={"code": "access_denied"}) from exc
    except PublishingError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from exc
    except SecretStoreError as exc:
        raise HTTPException(503, detail={"code": "secret_store_unavailable"}) from exc


class ProviderInfo(BaseModel):
    key: str
    auth: str


class MastodonConnectRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    instance_url: str = Field(min_length=4, max_length=300)


class MastodonConnectResponse(BaseModel):
    authorize_url: str


class BlueskyConnectRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    handle: str = Field(min_length=3, max_length=253)
    app_password: SecretStr = Field(min_length=1, max_length=200)
    service_url: str | None = Field(default=None, max_length=300)


class PublicationCreate(BaseModel):
    content_id: UUID
    channel_id: UUID
    scheduled_at: datetime | None = None


@router.get("/channels/providers", response_model=list[ProviderInfo])
async def list_providers() -> list[dict[str, str]]:
    return service.PROVIDERS


@router.get("/channels/mastodon/callback", include_in_schema=True)
async def mastodon_callback(
    session: SessionDep,
    deps: DepsDep,
    state: Annotated[str, Query(min_length=1, max_length=200)],
    code: Annotated[str | None, Query(max_length=2048)] = None,
    error: Annotated[str | None, Query(max_length=100)] = None,
) -> RedirectResponse:
    base = f"{deps.settings.console_url.rstrip('/')}/settings/channels"
    if error or not code:
        return RedirectResponse(f"{base}?{urlencode({'error': 'access_denied'})}", status_code=302)
    try:
        await service.complete_mastodon_connect(session, deps, code, state)
    except AuthorizationDeniedError:
        return RedirectResponse(f"{base}?error=access_denied", status_code=302)
    except PublishingError as exc:
        return RedirectResponse(f"{base}?{urlencode({'error': exc.code})}", status_code=302)
    except SecretStoreError:
        return RedirectResponse(f"{base}?error=secret_store_unavailable", status_code=302)
    return RedirectResponse(f"{base}?connected=mastodon", status_code=302)


@router.post(WORKSPACE + "/channels/mastodon/connect", response_model=MastodonConnectResponse)
async def mastodon_connect(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: MastodonConnectRequest,
    identity: Identity,
    session: SessionDep,
    deps: DepsDep,
    idempotency_key: IdempotencyKey,
) -> MastodonConnectResponse:
    url = await _guard(
        service.start_mastodon_connect(
            session, deps, identity, tenant_id, workspace_id, payload.instance_url, idempotency_key
        )
    )
    return MastodonConnectResponse(authorize_url=url)


@router.post(
    WORKSPACE + "/channels/bluesky/connect",
    response_model=service.ChannelView,
    status_code=status.HTTP_201_CREATED,
)
async def bluesky_connect(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: BlueskyConnectRequest,
    identity: Identity,
    session: SessionDep,
    deps: DepsDep,
    idempotency_key: IdempotencyKey,
) -> service.ChannelView:
    return await _guard(
        service.connect_bluesky(
            session,
            deps,
            identity,
            tenant_id,
            workspace_id,
            payload.handle,
            payload.app_password.get_secret_value(),
            payload.service_url,
            idempotency_key,
        )
    )


@router.get(WORKSPACE + "/channels", response_model=list[service.ChannelView])
async def list_channels(
    tenant_id: UUID, workspace_id: UUID, identity: Identity, session: SessionDep
) -> list[service.ChannelView]:
    return await _guard(service.list_channels(session, identity, tenant_id, workspace_id))


@router.delete(WORKSPACE + "/channels/{channel_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_channel(
    tenant_id: UUID,
    workspace_id: UUID,
    channel_id: UUID,
    identity: Identity,
    session: SessionDep,
    deps: DepsDep,
    idempotency_key: IdempotencyKey,
) -> Response:
    await _guard(
        service.delete_channel(
            session, deps, identity, tenant_id, workspace_id, channel_id, idempotency_key
        )
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    WORKSPACE + "/publications",
    response_model=service.PublicationView,
    status_code=status.HTTP_201_CREATED,
)
async def create_publication(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: PublicationCreate,
    response: Response,
    identity: Identity,
    session: SessionDep,
    deps: DepsDep,
    idempotency_key: IdempotencyKey,
) -> service.PublicationView:
    view, created = await _guard(
        service.create_publication(
            session,
            deps,
            identity,
            tenant_id,
            workspace_id,
            payload.content_id,
            payload.channel_id,
            payload.scheduled_at,
            idempotency_key,
        )
    )
    if not created:
        response.status_code = status.HTTP_200_OK
    return view


@router.get(WORKSPACE + "/publications", response_model=list[service.PublicationView])
async def list_publications(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: SessionDep,
    from_: Annotated[datetime | None, Query(alias="from")] = None,
    to: datetime | None = None,
    status_filter: Annotated[
        str | None,
        Query(
            alias="status",
            pattern="^(scheduled|publishing|published|failed|cancelled|blocked)$",
        ),
    ] = None,
) -> list[service.PublicationView]:
    return await _guard(
        service.list_publications(
            session,
            identity,
            tenant_id,
            workspace_id,
            from_=from_,
            to=to,
            status=status_filter,
        )
    )


@router.post(
    WORKSPACE + "/publications/{publication_id}/cancel", response_model=service.PublicationView
)
async def cancel_publication(
    tenant_id: UUID,
    workspace_id: UUID,
    publication_id: UUID,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> service.PublicationView:
    return await _guard(
        service.cancel_publication(
            session, identity, tenant_id, workspace_id, publication_id, idempotency_key
        )
    )
