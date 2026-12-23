"""Channel connections and publication scheduling (tenant-scoped, audited, idempotent)."""
# ruff: noqa: S608 - interpolated fragments are module constants; values are bound parameters

import hashlib
import hmac
import json
import logging
import secrets as stdlib_secrets
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

import httpx
from pydantic import BaseModel
from redis.asyncio import Redis
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationContext, Permission, authorize_membership
from app.core.config import Settings, get_settings
from app.core.jobs import enqueue_job, publish_job
from app.core.pagination import (
    Page,
    cursor_datetime,
    cursor_uuid,
    decode_cursor,
    make_page,
)
from app.core.secrets import SecretStore
from app.core.tenancy import tenant_transaction
from app.publishing.content import (
    ContentGateway,
    ContentNotPublishableError,
    ContentUnavailableError,
    LazyContentGateway,
)
from app.publishing.netguard import (
    Resolver,
    UnsafeUrlError,
    system_resolver,
    validate_public_https_url,
)
from app.publishing.providers import (
    MASTODON_SCOPES,
    BlueskyClient,
    MastodonClient,
    ProviderError,
    pkce_pair,
)

logger = logging.getLogger("aura.publishing")

PROVIDERS = [{"key": "mastodon", "auth": "oauth"}, {"key": "bluesky", "auth": "app_password"}]
OAUTH_STATE_TTL = 600
DEFAULT_BLUESKY_SERVICE = "https://bsky.social"
SECRET_PURPOSE_MASTODON_APP = "mastodon_app_client_secret"  # noqa: S105 - purpose label
SECRET_PURPOSE_CHANNEL = "channel_credentials"  # noqa: S105 - purpose label
MAX_SCHEDULE_AHEAD = timedelta(days=366)
MAX_HINT_COUNTDOWN = 3600


class PublishingError(Exception):
    def __init__(self, code: str, status: int = 422) -> None:
        self.code, self.status = code, status
        super().__init__(code)


@dataclass
class PublishingDeps:
    store: SecretStore
    http: httpx.AsyncClient
    redis: Redis
    settings: Settings = field(default_factory=get_settings)
    content: ContentGateway = field(default_factory=LazyContentGateway)
    resolver: Resolver = system_resolver
    session_factory: async_sessionmaker[AsyncSession] | None = None
    publisher: Callable[..., Awaitable[None]] = publish_job


class ChannelView(BaseModel):
    id: UUID
    provider: str
    display_name: str
    account_handle: str
    status: str
    created_at: datetime
    version: int
    last_synced_at: datetime | None = None
    sync_error: str | None = None


class MetricsView(BaseModel):
    likes: int
    reposts: int
    replies: int
    collected_at: datetime


class PublicationView(BaseModel):
    id: UUID
    content_id: UUID
    channel_id: UUID
    scheduled_at: datetime
    status: str
    external_url: str | None
    error_code: str | None
    published_at: datetime | None
    version: int
    metrics: MetricsView | None = None
    is_reply: bool = False


_CHANNEL_COLUMNS = (
    "id, provider, display_name, account_handle, status, created_at, version, "
    "engagement_synced_at AS last_synced_at, engagement_error AS sync_error"
)
_PUBLICATION_SELECT = (
    "SELECT p.id, p.content_asset_id AS content_id, p.channel_connection_id AS channel_id, "
    "p.scheduled_at, p.status, p.external_url, p.error_code, p.published_at, p.version, "
    "(p.reply_to IS NOT NULL) AS is_reply, "
    "m.collected_at AS m_at, m.metrics AS m_metrics FROM publications p "
    "LEFT JOIN LATERAL (SELECT collected_at, metrics FROM metric_observations o "
    "WHERE o.publication_id = p.id AND o.tenant_id = p.tenant_id "
    "ORDER BY o.collected_at DESC LIMIT 1) m ON true "
)


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def state_key(state: str) -> str:
    from app.core.cache import platform_key

    return platform_key("mastodon-oauth-state", _digest(state))


def _publication_view(row: Any) -> PublicationView:
    metrics = None
    if row.m_at is not None and row.m_metrics:
        raw = row.m_metrics if isinstance(row.m_metrics, dict) else json.loads(row.m_metrics)
        metrics = MetricsView(
            likes=raw.get("likes", 0),
            reposts=raw.get("reposts", 0),
            replies=raw.get("replies", 0),
            collected_at=row.m_at,
        )
    return PublicationView(
        id=row.id,
        content_id=row.content_id,
        channel_id=row.channel_id,
        scheduled_at=row.scheduled_at,
        status=row.status,
        external_url=row.external_url,
        error_code=row.error_code,
        published_at=row.published_at,
        version=row.version,
        metrics=metrics,
        is_reply=bool(row.is_reply),
    )


async def _guard_url(deps: PublishingDeps, url: str) -> tuple[str, str]:
    try:
        return await validate_public_https_url(url, deps.resolver)
    except UnsafeUrlError as exc:
        raise PublishingError(exc.code, 422) from exc


# ------------------------------------------------------------------ connections


async def list_channels(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID, workspace_id: UUID
) -> list[ChannelView]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    f"SELECT {_CHANNEL_COLUMNS} FROM channel_connections "
                    "WHERE tenant_id = :t AND workspace_id = :w AND status <> 'disabled' "
                    "ORDER BY created_at, id"
                ),
                {"t": tenant_id, "w": workspace_id},
            )
        ).all()
    return [ChannelView.model_validate(dict(row._mapping)) for row in rows]


async def _upsert_connection(
    session: AsyncSession,
    deps: PublishingDeps,
    ctx: AuthorizationContext,
    *,
    provider: str,
    display_name: str,
    account_handle: str,
    account_id: str,
    instance_url: str,
    scopes: str,
    secret_payload: dict[str, str],
    idempotency_key: str,
) -> ChannelView:
    tenant_id, workspace_id = ctx.tenant_id, ctx.workspace_id
    async with tenant_transaction(session, tenant_id, workspace_id):
        existing = (
            await session.execute(
                text(
                    "SELECT secret_id FROM channel_connections WHERE tenant_id = :t "
                    "AND workspace_id = :w AND provider = :p AND account_id = :a"
                ),
                {"t": tenant_id, "w": workspace_id, "p": provider, "a": account_id},
            )
        ).one_or_none()
        payload = json.dumps(secret_payload)
        existing_secret = existing.secret_id if existing is not None else None
        secret_id = await deps.store.put_secret(
            session,
            tenant_id,
            workspace_id,
            SECRET_PURPOSE_CHANNEL,
            payload,
            secret_id=existing_secret,
        )
        row = (
            await session.execute(
                text(
                    "INSERT INTO channel_connections (id, tenant_id, workspace_id, provider, "
                    "display_name, account_handle, account_id, instance_url, secret_id, status, "
                    "scopes, created_by) VALUES (:id, :t, :w, :p, :dn, :ah, :ai, :iu, :s, "
                    "'active', :sc, :u) ON CONFLICT (tenant_id, workspace_id, provider, "
                    "account_id) DO UPDATE SET display_name = EXCLUDED.display_name, "
                    "account_handle = EXCLUDED.account_handle, "
                    "instance_url = EXCLUDED.instance_url, "
                    "secret_id = EXCLUDED.secret_id, status = 'active', scopes = EXCLUDED.scopes, "
                    "engagement_error = NULL, engagement_next_at = NULL, "
                    "version = channel_connections.version + 1, updated_at = now() "
                    f"RETURNING {_CHANNEL_COLUMNS}"
                ),
                {
                    "id": uuid4(),
                    "t": tenant_id,
                    "w": workspace_id,
                    "p": provider,
                    "dn": display_name[:200],
                    "ah": account_handle[:300],
                    "ai": account_id[:300],
                    "iu": instance_url,
                    "s": secret_id,
                    "sc": scopes,
                    "u": ctx.user_id,
                },
            )
        ).one()
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=ctx.user_id,
            action=f"channel.{provider}.connected",
            resource_type="channel_connection",
            resource_id=row.id,
            idempotency_key=idempotency_key,
        )
    return ChannelView.model_validate(dict(row._mapping))


async def start_mastodon_connect(
    session: AsyncSession,
    deps: PublishingDeps,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    instance_url: str,
    idempotency_key: str,
) -> tuple[str, str]:
    """Return (authorize_url, browser_binder). The binder must be set as an HttpOnly cookie."""
    ctx = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.CHANNEL_MANAGE
    )
    origin, host = await _guard_url(deps, instance_url)
    redirect_uri = f"{deps.settings.public_api_url.rstrip('/')}/api/v1/channels/mastodon/callback"
    client = MastodonClient(deps.http, origin)
    app_id, client_id = await _get_or_register_app(
        session, deps, ctx, client, host, redirect_uri, idempotency_key
    )
    state = stdlib_secrets.token_urlsafe(32)
    binder = stdlib_secrets.token_urlsafe(32)
    verifier, challenge = pkce_pair()
    value = json.dumps(
        {
            "tenant_id": str(tenant_id),
            "workspace_id": str(workspace_id),
            "user_id": str(ctx.user_id),
            "issuer": identity.issuer,
            "subject": identity.subject,
            "audience": identity.audience,
            "origin": origin,
            "host": host,
            "app_id": str(app_id),
            "verifier": verifier,
            "idempotency_key": idempotency_key,
            "binder_hash": _digest(binder),
        }
    )
    try:
        stored = await deps.redis.set(state_key(state), value, ex=OAUTH_STATE_TTL, nx=True)
    except Exception as exc:
        raise PublishingError("oauth_state_unavailable", 503) from exc
    if not stored:
        raise PublishingError("oauth_state_unavailable", 503)
    return client.authorize_url(client_id, redirect_uri, state, challenge), binder


async def _get_or_register_app(
    session: AsyncSession,
    deps: PublishingDeps,
    ctx: AuthorizationContext,
    client: MastodonClient,
    host: str,
    redirect_uri: str,
    idempotency_key: str,
) -> tuple[UUID, str]:
    lookup = (
        "SELECT id, client_id, secret_id, scopes FROM mastodon_apps WHERE tenant_id = :t "
        "AND workspace_id = :w AND instance_host = :h AND redirect_uri = :r"
    )
    params = {"t": ctx.tenant_id, "w": ctx.workspace_id, "h": host, "r": redirect_uri}
    async with tenant_transaction(session, ctx.tenant_id, ctx.workspace_id):
        found = (await session.execute(text(lookup), params)).one_or_none()
    if found is not None and found.scopes == MASTODON_SCOPES:
        return found.id, found.client_id
    try:
        client_id, client_secret = await client.register_app(redirect_uri)
    except ProviderError as exc:
        raise PublishingError("instance_registration_failed", 502) from exc
    if found is not None:
        # The app was registered before the notification scope existed: re-register in place so
        # the authorization request can include every scope the console needs.
        async with tenant_transaction(session, ctx.tenant_id, ctx.workspace_id):
            await deps.store.put_secret(
                session, ctx.tenant_id, ctx.workspace_id, SECRET_PURPOSE_MASTODON_APP,
                client_secret, secret_id=found.secret_id,
            )  # fmt: skip
            await session.execute(
                text(
                    "UPDATE mastodon_apps SET client_id = :c, scopes = :sc WHERE id = :id "
                    "AND tenant_id = :t AND workspace_id = :w"
                ),
                {
                    "c": client_id, "sc": MASTODON_SCOPES, "id": found.id,
                    "t": ctx.tenant_id, "w": ctx.workspace_id,
                },
            )  # fmt: skip
        return found.id, client_id
    async with tenant_transaction(session, ctx.tenant_id, ctx.workspace_id):
        secret_id = await deps.store.put_secret(
            session, ctx.tenant_id, ctx.workspace_id, SECRET_PURPOSE_MASTODON_APP, client_secret
        )
        created = (
            await session.execute(
                text(
                    "INSERT INTO mastodon_apps (id, tenant_id, workspace_id, instance_host, "
                    "redirect_uri, client_id, secret_id, scopes) VALUES (:id, :t, :w, :h, :r, "
                    ":c, :s, :sc) ON CONFLICT (tenant_id, workspace_id, instance_host, "
                    "redirect_uri) DO NOTHING RETURNING id"
                ),
                {**params, "id": uuid4(), "c": client_id, "s": secret_id, "sc": MASTODON_SCOPES},
            )
        ).one_or_none()
        if created is None:  # lost a race: keep the winner, drop our orphan secret
            await deps.store.delete_secret(session, ctx.tenant_id, secret_id)
            found = (await session.execute(text(lookup), params)).one()
            return found.id, found.client_id
        await write_audit_event(
            session,
            tenant_id=ctx.tenant_id,
            workspace_id=ctx.workspace_id,
            actor_user_id=ctx.user_id,
            action="channel.mastodon.app_registered",
            resource_type="mastodon_app",
            resource_id=created.id,
            idempotency_key=idempotency_key,
        )
    return created.id, client_id


async def complete_mastodon_connect(
    session: AsyncSession, deps: PublishingDeps, code: str, state: str, binder: str | None
) -> ChannelView:
    try:
        raw = await deps.redis.getdel(state_key(state))
    except Exception as exc:
        raise PublishingError("oauth_state_unavailable", 503) from exc
    if not raw:
        raise PublishingError("invalid_state", 400)
    pending = json.loads(raw)
    # Login-CSRF defence: the callback must come from the browser that started the flow.
    expected = pending.get("binder_hash")
    if (
        not binder
        or not isinstance(expected, str)
        or not hmac.compare_digest(_digest(binder), expected)
    ):
        raise PublishingError("invalid_state", 400)
    tenant_id, workspace_id = UUID(pending["tenant_id"]), UUID(pending["workspace_id"])
    identity = IdentityPrincipal(
        subject=pending["subject"], issuer=pending["issuer"], audience=pending["audience"]
    )
    # The caller must still hold channel:manage when the browser returns.
    ctx = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.CHANNEL_MANAGE
    )
    if str(ctx.user_id) != pending["user_id"]:
        raise PublishingError("invalid_state", 400)
    origin, _host = await _guard_url(deps, pending["origin"])
    async with tenant_transaction(session, tenant_id, workspace_id):
        app = (
            await session.execute(
                text(
                    "SELECT client_id, secret_id, redirect_uri FROM mastodon_apps "
                    "WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                ),
                {"id": UUID(pending["app_id"]), "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
        if app is None:
            raise PublishingError("invalid_state", 400)
        client_secret = (
            await deps.store.get_secret(
                session, tenant_id, app.secret_id, SECRET_PURPOSE_MASTODON_APP
            )
        ).decode()
    client = MastodonClient(deps.http, origin)
    try:
        token = await client.exchange_code(
            app.client_id, client_secret, app.redirect_uri, code, pending["verifier"]
        )
        account = await client.verify_credentials(token)
    except ProviderError as exc:
        raise PublishingError(exc.code, 502) from exc
    return await _upsert_connection(
        session,
        deps,
        ctx,
        provider="mastodon",
        display_name=account.display_name,
        account_handle=f"@{account.handle}@{pending['host']}"
        if "@" not in account.handle
        else f"@{account.handle}",
        account_id=account.account_id,
        instance_url=origin,
        scopes=MASTODON_SCOPES,
        secret_payload={"access_token": token, "app_id": pending["app_id"]},
        idempotency_key=pending["idempotency_key"],
    )


async def connect_bluesky(
    session: AsyncSession,
    deps: PublishingDeps,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    handle: str,
    app_password: str,
    service_url: str | None,
    idempotency_key: str,
) -> ChannelView:
    ctx = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.CHANNEL_MANAGE
    )
    origin, _ = await _guard_url(deps, service_url or DEFAULT_BLUESKY_SERVICE)
    try:
        created = await BlueskyClient(deps.http, origin).create_session(
            handle.strip().lstrip("@"), app_password
        )
    except ProviderError as exc:
        raise PublishingError(exc.code, 422 if exc.kind == "permanent" else 502) from exc
    # The app password is never stored; only the DID and the rotating refresh token are kept.
    account_handle = str(created.get("handle") or handle.strip().lstrip("@"))
    return await _upsert_connection(
        session,
        deps,
        ctx,
        provider="bluesky",
        display_name=account_handle,
        account_handle=account_handle,
        account_id=created["did"],
        instance_url=origin,
        scopes="atproto",
        secret_payload={"refresh_jwt": created["refreshJwt"], "did": created["did"]},
        idempotency_key=idempotency_key,
    )


async def delete_channel(
    session: AsyncSession,
    deps: PublishingDeps,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    channel_id: UUID,
    idempotency_key: str,
) -> None:
    ctx = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.CHANNEL_MANAGE
    )
    credentials: dict[str, str] | None = None
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    "SELECT provider, instance_url, secret_id, status FROM channel_connections "
                    "WHERE id = :id AND tenant_id = :t AND workspace_id = :w FOR UPDATE"
                ),
                {"id": channel_id, "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
        if row is None:
            raise PublishingError("channel_not_found", 404)
        if row.secret_id is not None:
            try:
                credentials = await deps.store.get_json(
                    session, tenant_id, row.secret_id, SECRET_PURPOSE_CHANNEL
                )
            except Exception:
                logger.warning("channel credentials unreadable during removal")
    if credentials is not None:
        await _revoke_best_effort(session, deps, ctx, row, credentials)
    async with tenant_transaction(session, tenant_id, workspace_id):
        await session.execute(
            text(
                "UPDATE publications SET status = 'cancelled', error_code = 'channel_removed', "
                "version = version + 1, updated_at = now() WHERE tenant_id = :t "
                "AND channel_connection_id = :c AND status IN ('scheduled', 'blocked')"
            ),
            {"t": tenant_id, "c": channel_id},
        )
        # Third-party text is kept only while the account stays connected.
        await session.execute(
            text("DELETE FROM social_engagements WHERE tenant_id = :t AND channel_id = :c"),
            {"t": tenant_id, "c": channel_id},
        )
        await session.execute(
            text(
                "UPDATE channel_connections SET status = 'disabled', secret_id = NULL, "
                "version = version + 1, updated_at = now() WHERE id = :id AND tenant_id = :t"
            ),
            {"id": channel_id, "t": tenant_id},
        )
        if row.secret_id is not None:
            await deps.store.delete_secret(session, tenant_id, row.secret_id)
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=ctx.user_id,
            action="channel.removed",
            resource_type="channel_connection",
            resource_id=channel_id,
            idempotency_key=idempotency_key,
        )


async def _revoke_best_effort(
    session: AsyncSession,
    deps: PublishingDeps,
    ctx: AuthorizationContext,
    row: Any,
    credentials: dict[str, str],
) -> None:
    try:
        origin, host = await validate_public_https_url(row.instance_url, deps.resolver)
        if row.provider == "bluesky":
            await BlueskyClient(deps.http, origin).delete_session(credentials["refresh_jwt"])
            return
        async with tenant_transaction(session, ctx.tenant_id, ctx.workspace_id):
            app = (
                await session.execute(
                    text(
                        "SELECT client_id, secret_id FROM mastodon_apps WHERE id = :id "
                        "AND tenant_id = :t AND workspace_id = :w AND instance_host = :h"
                    ),
                    {
                        "id": UUID(credentials["app_id"]),
                        "t": ctx.tenant_id,
                        "w": ctx.workspace_id,
                        "h": host,
                    },
                )
            ).one_or_none()
            secret = (
                None
                if app is None
                else (
                    await deps.store.get_secret(
                        session, ctx.tenant_id, app.secret_id, SECRET_PURPOSE_MASTODON_APP
                    )
                ).decode()
            )
        if app is not None and secret is not None:
            await MastodonClient(deps.http, origin).revoke(
                app.client_id, secret, credentials["access_token"]
            )
    except Exception:  # revocation is best effort; local deletion always proceeds
        logger.warning("remote token revocation failed", extra={"provider": row.provider})


# ------------------------------------------------------------------ publications


async def enqueue_publish_job(
    session: AsyncSession,
    deps: PublishingDeps,
    tenant_id: UUID,
    workspace_id: UUID,
    publication_id: UUID,
    seq: int,
    run_at: datetime,
) -> None:
    """Durable job due at ``run_at``: enqueue (no immediate hint), set next_run_at, then hint.
    If the hint is lost the stale-job sweeper re-publishes it once due."""

    async def no_hint(*_args: Any, **_kwargs: Any) -> None:
        return None

    job = await enqueue_job(
        session,
        tenant_id,
        workspace_id,
        "publish.execute",
        {"publication_id": str(publication_id)},
        f"publish:{publication_id}:{seq}",
        max_attempts=deps.settings.publishing_max_attempts,
        publisher=no_hint,
    )
    delay = max(0, int((run_at - datetime.now(UTC)).total_seconds()))
    if delay:
        async with tenant_transaction(session, tenant_id, workspace_id):
            await session.execute(
                text(
                    "UPDATE jobs SET next_run_at = :at, updated_at = now() "
                    "WHERE id = :id AND status = 'queued'"
                ),
                {"at": run_at, "id": job.job_id},
            )
    try:
        await deps.publisher(
            job.job_id, tenant_id, workspace_id, countdown=min(delay, MAX_HINT_COUNTDOWN)
        )
    except Exception:
        logger.warning(
            "publish hint failed; sweeper will recover", extra={"job_id": str(job.job_id)}
        )


async def create_publication(
    session: AsyncSession,
    deps: PublishingDeps,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    content_id: UUID,
    channel_id: UUID,
    scheduled_at: datetime | None,
    idempotency_key: str,
) -> tuple[PublicationView, bool]:
    ctx = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    now = datetime.now(UTC)
    when = scheduled_at or now
    if when.tzinfo is None:
        raise PublishingError("scheduled_at_requires_timezone", 422)
    if when > now + MAX_SCHEDULE_AHEAD:
        raise PublishingError("scheduled_at_too_far", 422)
    when = max(when, now)
    async with tenant_transaction(session, tenant_id, workspace_id):
        channel = (
            await session.execute(
                text(
                    "SELECT status FROM channel_connections WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w"
                ),
                {"id": channel_id, "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
    if channel is None or channel.status == "disabled":
        raise PublishingError("channel_not_found", 404)
    if channel.status != "active":
        raise PublishingError("channel_not_active", 409)
    try:
        content = await deps.content.get_publishable_version(
            session, tenant_id, workspace_id, content_id
        )
    except ContentUnavailableError as exc:
        raise PublishingError("content_unavailable", 503) from exc
    except ContentNotPublishableError as exc:
        raise PublishingError("content_not_publishable", 422) from exc

    publication_id = uuid4()
    async with tenant_transaction(session, tenant_id, workspace_id):
        reply_ref = (
            await session.execute(
                text(
                    "SELECT provider_ref FROM social_engagements WHERE tenant_id = :t "
                    "AND workspace_id = :w AND channel_id = :c AND reply_content_id = :a "
                    "ORDER BY created_at DESC LIMIT 1"
                ),
                {"t": tenant_id, "w": workspace_id, "c": channel_id, "a": content_id},
            )
        ).scalar_one_or_none()
        if reply_ref is not None and not isinstance(reply_ref, dict):
            reply_ref = json.loads(reply_ref)
        row = (
            await session.execute(
                text(
                    "INSERT INTO publications (id, tenant_id, workspace_id, content_asset_id, "
                    "content_version_id, channel_connection_id, scheduled_at, created_by, "
                    "idempotency_key, reply_to) VALUES (:id, :t, :w, :a, :v, :c, :at, :u, :k, "
                    "CAST(:rt AS jsonb)) "
                    "ON CONFLICT (channel_connection_id, content_version_id) DO NOTHING "
                    "RETURNING id, schedule_seq"
                ),
                {
                    "id": publication_id,
                    "t": tenant_id,
                    "w": workspace_id,
                    "a": content_id,
                    "v": content.version_id,
                    "c": channel_id,
                    "at": when,
                    "u": ctx.user_id,
                    "k": idempotency_key,
                    "rt": json.dumps(reply_ref) if reply_ref else None,
                },
            )
        ).one_or_none()
        created = row is not None
        if row is None:
            row = (
                await session.execute(
                    text(
                        "UPDATE publications SET status = 'scheduled', scheduled_at = :at, "
                        "attempts = 0, error_code = NULL, schedule_seq = schedule_seq + 1, "
                        "idempotency_key = :k, version = version + 1, updated_at = now() "
                        "WHERE tenant_id = :t AND channel_connection_id = :c "
                        "AND content_version_id = :v "
                        "AND status IN ('failed', 'cancelled', 'blocked') "
                        "RETURNING id, schedule_seq"
                    ),
                    {
                        "t": tenant_id,
                        "c": channel_id,
                        "v": content.version_id,
                        "at": when,
                        "k": idempotency_key,
                    },
                )
            ).one_or_none()
            created = row is not None  # re-armed a terminal publication
            if row is None:  # idempotent replay of an existing live/published publication
                row = (
                    await session.execute(
                        text(
                            "SELECT id, schedule_seq FROM publications WHERE tenant_id = :t "
                            "AND channel_connection_id = :c AND content_version_id = :v"
                        ),
                        {"t": tenant_id, "c": channel_id, "v": content.version_id},
                    )
                ).one()
            publication_id = row.id
        if created:
            await write_audit_event(
                session,
                tenant_id=tenant_id,
                workspace_id=workspace_id,
                actor_user_id=ctx.user_id,
                action="publication.scheduled",
                resource_type="publication",
                resource_id=publication_id,
                idempotency_key=idempotency_key,
            )
    if created:
        try:
            await deps.content.mark_scheduled(
                session,
                tenant_id,
                workspace_id,
                content_id,
                content.version_id,
                actor_user_id=ctx.user_id,
                idempotency_key=f"publication:{publication_id}:scheduled",
            )
        except Exception:
            logger.warning(
                "content mark_scheduled failed", extra={"publication": str(publication_id)}
            )
        await enqueue_publish_job(
            session, deps, tenant_id, workspace_id, publication_id, row.schedule_seq, when
        )
    return await _get_publication(session, tenant_id, workspace_id, publication_id), created


async def _get_publication(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, publication_id: UUID
) -> PublicationView:
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    _PUBLICATION_SELECT
                    + "WHERE p.id = :id AND p.tenant_id = :t AND p.workspace_id = :w"
                ),
                {"id": publication_id, "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
    if row is None:
        raise PublishingError("publication_not_found", 404)
    return _publication_view(row)


async def list_publications(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    from_: datetime | None,
    to: datetime | None,
    status: str | None,
    limit: int = 200,
    cursor: str | None = None,
) -> Page:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    after: tuple[datetime, UUID] | None = None
    if cursor:
        scheduled, ident = decode_cursor(cursor, 2)
        after = (cursor_datetime(scheduled), cursor_uuid(ident))
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    _PUBLICATION_SELECT + "WHERE p.tenant_id = :t AND p.workspace_id = :w "
                    "AND (CAST(:since AS timestamptz) IS NULL OR p.scheduled_at >= :since) "
                    "AND (CAST(:until AS timestamptz) IS NULL OR p.scheduled_at < :until) "
                    "AND (CAST(:status AS text) IS NULL OR p.status = :status) "
                    "AND (CAST(:ca AS timestamptz) IS NULL "
                    "OR (p.scheduled_at, p.id) > (CAST(:ca AS timestamptz), CAST(:ci AS uuid))) "
                    "ORDER BY p.scheduled_at, p.id LIMIT :limit"
                ),
                {
                    "t": tenant_id,
                    "w": workspace_id,
                    "since": from_,
                    "until": to,
                    "status": status,
                    "ca": after[0] if after else None,
                    "ci": after[1] if after else None,
                    "limit": limit + 1,
                },
            )
        ).all()
    return make_page(
        rows, limit, [_publication_view(row) for row in rows], lambda r: (r.scheduled_at, r.id)
    )


async def cancel_publication(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    publication_id: UUID,
    idempotency_key: str,
) -> PublicationView:
    ctx = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        updated = (
            await session.execute(
                text(
                    "UPDATE publications SET status = 'cancelled', error_code = NULL, "
                    "version = version + 1, updated_at = now() WHERE id = :id "
                    "AND tenant_id = :t AND workspace_id = :w "
                    "AND status IN ('scheduled', 'blocked', 'failed') RETURNING id"
                ),
                {"id": publication_id, "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
        if updated is not None:
            await write_audit_event(
                session,
                tenant_id=tenant_id,
                workspace_id=workspace_id,
                actor_user_id=ctx.user_id,
                action="publication.cancelled",
                resource_type="publication",
                resource_id=publication_id,
                idempotency_key=idempotency_key,
            )
    view = await _get_publication(session, tenant_id, workspace_id, publication_id)
    if view.status not in ("cancelled",):
        raise PublishingError("publication_not_cancellable", 409)
    return view


# ------------------------------------------------------------------ metrics sweep


async def sweep_metric_collections(
    session_factory: async_sessionmaker[AsyncSession],
    deps: PublishingDeps,
    *,
    limit: int = 200,
) -> int:
    """Beat entry point: enqueue one collect job per due publication (hourly idempotency)."""
    from app.core.tenancy import RUNTIME_DATABASE_ROLE

    async with session_factory() as session:
        async with session.begin():
            await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
            rows = (
                await session.execute(
                    text(
                        "SELECT publication_id, tenant_id, workspace_id "
                        "FROM due_metric_collections(:d, :a, :n)"
                    ),
                    {"d": deps.settings.metrics_collection_days, "a": 3300, "n": limit},
                )
            ).all()
    bucket = datetime.now(UTC).strftime("%Y%m%d%H")
    for row in rows:
        async with session_factory() as session:
            await enqueue_job(
                session,
                row.tenant_id,
                row.workspace_id,
                "publish.collect_metrics",
                {"publication_id": str(row.publication_id)},
                f"metrics:{row.publication_id}:{bucket}",
                max_attempts=3,
            )
    return len(rows)
