"""Policy-gated publication execution and metrics collection (worker side).

Every attempt runs the gate in a fixed order and records its outcome as an audit event
(``publication.policy.*`` for gate decisions, ``publication.attempt.*`` for provider attempts).
Gate deferrals (emergency stop, quiet hours, per-connection rate limit, early delivery) never
consume an attempt; they enqueue a fresh job due later. Transient provider errors use the job
framework's bounded backoff; 429 uses the provider's Retry-After; 401 marks needs_reauth.
"""

import json
import logging
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, time, timedelta
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import write_audit_event
from app.core.cache import tenant_key
from app.core.emergency import is_stopped
from app.core.entitlements import EntitlementDeniedError, commit_reservation, reserve_quota
from app.core.jobs import JobContext, JobPermanentError, JobRetryableError
from app.core.secrets import SecretStoreError
from app.core.tenancy import tenant_transaction
from app.models import StopCapability
from app.publishing.content import (
    ContentNotPublishableError,
    ContentUnavailableError,
    PublishableContent,
)
from app.publishing.netguard import UnsafeUrlError, validate_public_https_url
from app.publishing.providers import (
    BlueskyChannel,
    BlueskyClient,
    MastodonChannel,
    MastodonClient,
    ProviderError,
    Receipt,
)
from app.publishing.service import (
    SECRET_PURPOSE_CHANNEL,
    PublishingDeps,
    enqueue_publish_job,
)
from app.publishing.text import BLUESKY_MAX_BYTES, BLUESKY_MAX_GRAPHEMES, grapheme_length

logger = logging.getLogger("aura.publishing")

NOT_DUE_SLACK = timedelta(seconds=2)
STOP_DEFER_SECONDS = 60
GATE_LOCK_SECONDS = 30
ACTIVE_STATUSES = ("scheduled", "publishing")


@dataclass(frozen=True)
class _Pub:
    id: UUID
    tenant_id: UUID
    workspace_id: UUID
    asset_id: UUID
    version_id: UUID
    connection_id: UUID
    scheduled_at: datetime
    status: str
    attempts: int
    schedule_seq: int
    receipts: list[dict[str, Any]]
    created_by: UUID
    provider: str
    conn_status: str
    instance_url: str
    secret_id: UUID | None
    account_id: str
    account_handle: str
    reply_to: dict[str, Any] | None = None


def _scope(deps: PublishingDeps, tenant_id: UUID, workspace_id: UUID):  # noqa: ANN202
    @asynccontextmanager
    async def manager():  # noqa: ANN202
        assert deps.session_factory is not None
        async with deps.session_factory() as session:
            async with tenant_transaction(session, tenant_id, workspace_id):
                yield session

    return manager()


async def _load(
    deps: PublishingDeps, tenant_id: UUID, workspace_id: UUID, pid: UUID
) -> _Pub | None:
    async with _scope(deps, tenant_id, workspace_id) as session:
        row = (
            await session.execute(
                text(
                    "SELECT p.id, p.tenant_id, p.workspace_id, p.content_asset_id, "
                    "p.content_version_id, p.channel_connection_id, p.scheduled_at, p.status, "
                    "p.attempts, p.schedule_seq, p.receipts, p.created_by, c.provider, "
                    "c.status AS conn_status, c.instance_url, c.secret_id, c.account_id, "
                    "c.account_handle, p.reply_to FROM publications p JOIN channel_connections c "
                    "ON c.id = p.channel_connection_id AND c.tenant_id = p.tenant_id "
                    "WHERE p.id = :id AND p.tenant_id = :t AND p.workspace_id = :w"
                ),
                {"id": pid, "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
    if row is None:
        return None
    receipts = row.receipts if isinstance(row.receipts, list) else json.loads(row.receipts)
    return _Pub(
        row.id, row.tenant_id, row.workspace_id, row.content_asset_id, row.content_version_id,
        row.channel_connection_id, row.scheduled_at, row.status, row.attempts, row.schedule_seq,
        receipts, row.created_by, row.provider, row.conn_status, row.instance_url,
        row.secret_id, row.account_id, row.account_handle,
        _json_object(row.reply_to),
    )  # fmt: skip


def _json_object(raw: Any) -> dict[str, Any] | None:
    if raw is None:
        return None
    value = raw if isinstance(raw, dict) else json.loads(raw)
    return value if isinstance(value, dict) else None


async def _audit(deps: PublishingDeps, pub: _Pub, action: str, key: str) -> None:
    async with _scope(deps, pub.tenant_id, pub.workspace_id) as session:
        await write_audit_event(
            session,
            tenant_id=pub.tenant_id,
            workspace_id=pub.workspace_id,
            actor_user_id=pub.created_by,
            action=action,
            resource_type="publication",
            resource_id=pub.id,
            idempotency_key=key[:160],
        )


async def _set_status(
    deps: PublishingDeps,
    pub: _Pub,
    status: str,
    code: str | None,
    *,
    audit_action: str,
    audit_key: str,
    extra_sql: str = "",
    params: dict[str, Any] | None = None,
) -> None:
    async with _scope(deps, pub.tenant_id, pub.workspace_id) as session:
        await session.execute(
            text(
                f"UPDATE publications SET status = :status, error_code = :code, "  # noqa: S608
                f"version = version + 1, updated_at = now(){extra_sql} "
                "WHERE id = :id AND tenant_id = :t AND status IN ('scheduled', 'publishing')"
            ),
            {"status": status, "code": code, "id": pub.id, "t": pub.tenant_id, **(params or {})},
        )
        await write_audit_event(
            session,
            tenant_id=pub.tenant_id,
            workspace_id=pub.workspace_id,
            actor_user_id=pub.created_by,
            action=audit_action,
            resource_type="publication",
            resource_id=pub.id,
            idempotency_key=audit_key[:160],
        )


async def _block(deps: PublishingDeps, pub: _Pub, code: str) -> None:
    await _set_status(
        deps, pub, "blocked", code,
        audit_action=f"publication.policy.{code}",
        audit_key=f"{pub.id}:{pub.schedule_seq}",
    )  # fmt: skip


async def _fail(deps: PublishingDeps, pub: _Pub, code: str, attempt: int) -> None:
    await _set_status(
        deps, pub, "failed", code,
        audit_action=f"publication.attempt.failed.{code}"[:120],
        audit_key=f"{pub.id}:{attempt}",
    )  # fmt: skip


async def _defer(
    deps: PublishingDeps, pub: _Pub, seconds: float, code: str, *, audited: bool = True
) -> None:
    """Re-schedule without consuming an attempt: new job due later, then bump the sequence."""
    seconds = max(1.0, seconds)
    run_at = datetime.now(UTC) + timedelta(seconds=seconds)
    assert deps.session_factory is not None
    async with deps.session_factory() as session:
        await enqueue_publish_job(
            session, deps, pub.tenant_id, pub.workspace_id, pub.id, pub.schedule_seq + 1, run_at
        )
    async with _scope(deps, pub.tenant_id, pub.workspace_id) as session:
        await session.execute(
            text(
                "UPDATE publications SET status = 'scheduled', error_code = :code, "
                "schedule_seq = :seq, updated_at = now() WHERE id = :id AND tenant_id = :t "
                "AND status IN ('scheduled', 'publishing') AND schedule_seq < :seq"
            ),
            {"code": code, "seq": pub.schedule_seq + 1, "id": pub.id, "t": pub.tenant_id},
        )
    if audited:
        await _audit(
            deps, pub, f"publication.policy.deferred.{code}"[:120], f"{pub.id}:{pub.schedule_seq}"
        )


def quiet_hours_end(now: datetime, spec: str | None) -> datetime | None:
    """UTC ``HH:MM-HH:MM`` window (may wrap midnight). Returns when it ends if ``now`` is in it."""
    if not spec:
        return None
    start_text, end_text = spec.split("-")
    start = time.fromisoformat(start_text)
    end = time.fromisoformat(end_text)
    current = now.timetz().replace(tzinfo=None)
    if start == end:
        return None
    inside = start <= current < end if start < end else current >= start or current < end
    if not inside:
        return None
    end_at = datetime.combine(now.date(), end, tzinfo=UTC)
    if end_at <= now:
        end_at += timedelta(days=1)
    return end_at


async def _gate_rate(deps: PublishingDeps, pub: _Pub) -> int | None:
    """Return seconds to wait when the connection is throttled; fail closed on Valkey errors."""
    window = 3600
    key = tenant_key(pub.tenant_id, pub.workspace_id, "pubrl", str(pub.connection_id))
    block_key = tenant_key(pub.tenant_id, pub.workspace_id, "pubblock", str(pub.connection_id))
    try:
        blocked = await deps.redis.ttl(block_key)
        if blocked and blocked > 0:
            return int(blocked)
        count = await deps.redis.incr(key)
        if count == 1:
            await deps.redis.expire(key, window)
        if count > deps.settings.publishing_rate_per_connection_per_hour:
            remaining = await deps.redis.ttl(key)
            return int(remaining) if remaining and remaining > 0 else window
    except Exception:
        return STOP_DEFER_SECONDS
    return None


def _precheck(provider: str, posts: list[str]) -> None:
    for item in posts:
        if not item.strip():
            raise ProviderError("permanent", "content_empty")
        if provider == "bluesky" and (
            grapheme_length(item) > BLUESKY_MAX_GRAPHEMES or len(item.encode()) > BLUESKY_MAX_BYTES
        ):
            raise ProviderError("permanent", "content_too_long")


async def open_channel(
    deps: PublishingDeps,
    tenant_id: UUID,
    workspace_id: UUID,
    connection_id: UUID,
    provider: str,
    instance_url: str,
    secret_id: UUID | None,
    account_handle: str,
) -> MastodonChannel | BlueskyChannel:
    """Build an authenticated channel client; re-validates the host and rotates Bluesky tokens."""
    origin, _ = await validate_public_https_url(instance_url, deps.resolver)
    if secret_id is None:
        raise ProviderError("auth", "needs_reauth")
    async with _scope(deps, tenant_id, workspace_id) as session:
        secret = await deps.store.get_json(session, tenant_id, secret_id, SECRET_PURPOSE_CHANNEL)
    if provider == "mastodon":
        return MastodonChannel(MastodonClient(deps.http, origin), secret["access_token"])
    lock = tenant_key(tenant_id, workspace_id, "bsky-session", str(connection_id))
    try:
        got = await deps.redis.set(lock, "1", nx=True, ex=GATE_LOCK_SECONDS)
    except Exception as exc:
        raise ProviderError("transient", "session_lock_unavailable") from exc
    if not got:
        raise ProviderError("transient", "session_busy")
    try:
        client = BlueskyClient(deps.http, origin)
        session_data = await client.refresh_session(secret["refresh_jwt"])
        async with _scope(deps, tenant_id, workspace_id) as session:
            await deps.store.put_secret(
                session,
                tenant_id,
                workspace_id,
                SECRET_PURPOSE_CHANNEL,
                json.dumps({"refresh_jwt": session_data["refreshJwt"], "did": session_data["did"]}),
                secret_id=secret_id,
            )
    finally:
        try:
            await deps.redis.delete(lock)
        except Exception:
            logger.warning("session lock release failed; TTL will expire it")
    return BlueskyChannel(client, session_data["accessJwt"], session_data["did"], account_handle)


async def _open_channel(deps: PublishingDeps, pub: _Pub) -> MastodonChannel | BlueskyChannel:
    return await open_channel(
        deps, pub.tenant_id, pub.workspace_id, pub.connection_id, pub.provider,
        pub.instance_url, pub.secret_id, pub.account_handle,
    )  # fmt: skip


async def _mark_needs_reauth(deps: PublishingDeps, pub: _Pub) -> None:
    async with _scope(deps, pub.tenant_id, pub.workspace_id) as session:
        await session.execute(
            text(
                "UPDATE channel_connections SET status = 'needs_reauth', version = version + 1, "
                "updated_at = now() WHERE id = :id AND tenant_id = :t AND status = 'active'"
            ),
            {"id": pub.connection_id, "t": pub.tenant_id},
        )


async def _save_receipts(deps: PublishingDeps, pub: _Pub, receipts: list[Receipt]) -> None:
    async with _scope(deps, pub.tenant_id, pub.workspace_id) as session:
        await session.execute(
            text(
                "UPDATE publications SET receipts = CAST(:r AS jsonb), updated_at = now() "
                "WHERE id = :id AND tenant_id = :t"
            ),
            {"r": json.dumps([r.as_dict() for r in receipts]), "id": pub.id, "t": pub.tenant_id},
        )


async def execute_publication(deps: PublishingDeps, context: JobContext) -> None:
    tenant_id, workspace_id = context.tenant_id, context.workspace_id
    try:
        pid = UUID(str(context.payload["publication_id"]))
    except (KeyError, ValueError) as exc:
        raise JobPermanentError("invalid_payload") from exc
    pub = await _load(deps, tenant_id, workspace_id, pid)
    if pub is None or pub.status not in ACTIVE_STATUSES:
        return  # cancelled, published or gone: nothing to do (idempotent)

    now = datetime.now(UTC)
    if pub.scheduled_at > now + NOT_DUE_SLACK:
        return await _defer(
            deps, pub, (pub.scheduled_at - now).total_seconds(), "not_due", audited=False
        )

    # --- policy gate -------------------------------------------------------------------
    try:
        stopped = await is_stopped(
            _fresh(deps), tenant_id, StopCapability.PUBLISHING
        ) or await is_stopped(_fresh(deps), tenant_id, StopCapability.ALL)
    except Exception:
        stopped = True  # unknown state fails closed
    if stopped:
        return await _defer(deps, pub, STOP_DEFER_SECONDS, "emergency_stop")
    if pub.conn_status != "active":
        return await _block(deps, pub, "connection_inactive")
    quiet_end = quiet_hours_end(now, deps.settings.publishing_quiet_hours)
    if quiet_end is not None:
        return await _defer(deps, pub, (quiet_end - now).total_seconds(), "quiet_hours")

    try:
        content = await deps.content.get_publishable_version(
            _fresh(deps), tenant_id, workspace_id, pub.asset_id
        )
    except ContentUnavailableError as exc:
        raise JobRetryableError("content_unavailable") from exc
    except ContentNotPublishableError:
        return await _block(deps, pub, "content_not_publishable")
    if content.version_id != pub.version_id:
        return await _block(deps, pub, "content_version_changed")
    posts = content.posts()
    try:
        _precheck(pub.provider, posts)
    except ProviderError as exc:
        return await _block(deps, pub, exc.code)

    if pub.attempts >= deps.settings.publishing_max_attempts:
        return await _fail(deps, pub, "max_attempts_exceeded", pub.attempts)
    try:
        reservation = await reserve_quota(
            _fresh(deps), tenant_id, workspace_id, "publications.monthly", 1,
            f"publication:{pub.id}:{pub.schedule_seq}", ttl=timedelta(hours=24),
        )  # fmt: skip
    except EntitlementDeniedError as exc:
        return await _block(deps, pub, exc.code)
    wait = await _gate_rate(deps, pub)
    if wait is not None:
        return await _defer(deps, pub, wait, "rate_limited_local")

    # --- attempt -----------------------------------------------------------------------
    async with _scope(deps, tenant_id, workspace_id) as session:
        attempt = (
            await session.execute(
                text(
                    "UPDATE publications SET status = 'publishing', attempts = attempts + 1, "
                    "error_code = NULL, quota_reservation_id = :r, updated_at = now() "
                    "WHERE id = :id AND tenant_id = :t AND status IN ('scheduled', 'publishing') "
                    "RETURNING attempts"
                ),
                {"r": reservation.reservation_id, "id": pub.id, "t": tenant_id},
            )
        ).scalar_one_or_none()
    if attempt is None:
        return  # cancelled while the gate ran
    try:
        receipts = await _post_all(deps, pub, posts)
    except UnsafeUrlError:
        return await _block(deps, pub, "instance_url_not_permitted")
    except SecretStoreError as exc:
        await _audit(deps, pub, "publication.attempt.secret_unavailable", f"{pub.id}:{attempt}")
        return await _block(deps, pub, exc.code)
    except ProviderError as exc:
        return await _on_provider_error(deps, pub, exc, attempt)
    await _complete(deps, pub, content, receipts, attempt, reservation.reservation_id)


def _fresh(deps: PublishingDeps) -> AsyncSession:
    assert deps.session_factory is not None
    return deps.session_factory()


async def _post_all(deps: PublishingDeps, pub: _Pub, posts: list[str]) -> list[Receipt]:
    channel = await _open_channel(deps, pub)
    receipts = [Receipt.from_dict(r) for r in pub.receipts]
    parent, root = _reply_refs(pub.reply_to)
    for index in range(len(receipts), len(posts)):
        key = str(pub.id) if index == 0 else f"{pub.id}:{index}"
        receipt = await channel.post(
            posts[index],
            key,
            receipts[-1] if receipts else parent,
            receipts[0] if receipts else root,
        )
        receipts.append(receipt)
        await _save_receipts(deps, pub, receipts)  # resume point if a later item fails
    return receipts


def _reply_refs(ref: dict[str, Any] | None) -> tuple[Receipt | None, Receipt | None]:
    """Provider reply references captured with the engagement (ids only, never free text)."""
    if not ref:
        return None, None
    ident = str(ref.get("id") or ref.get("uri") or "")
    if not ident:
        return None, None
    parent = Receipt(id=ident, uri=ref.get("uri"), cid=ref.get("cid"))
    root = None
    if ref.get("root_uri") and ref.get("root_cid"):
        root = Receipt(id=ref["root_uri"], uri=ref["root_uri"], cid=ref["root_cid"])
    return parent, root


async def _on_provider_error(
    deps: PublishingDeps, pub: _Pub, error: ProviderError, attempt: int
) -> None:
    await _audit(deps, pub, f"publication.attempt.{error.kind}"[:120], f"{pub.id}:{attempt}")
    if error.kind == "auth":
        await _mark_needs_reauth(deps, pub)
        return await _fail(deps, pub, "needs_reauth", attempt)
    if error.kind == "permanent":
        return await _fail(deps, pub, error.code, attempt)
    if attempt >= deps.settings.publishing_max_attempts:
        return await _fail(deps, pub, "max_attempts_exceeded", attempt)
    if error.kind == "rate_limited":
        delay = error.retry_after or 60
        try:
            block_key = tenant_key(
                pub.tenant_id, pub.workspace_id, "pubblock", str(pub.connection_id)
            )
            await deps.redis.set(block_key, "1", ex=delay)
        except Exception:
            logger.warning("rate-limit block key not stored")
        return await _defer(deps, pub, delay, "provider_rate_limited", audited=False)
    async with _scope(deps, pub.tenant_id, pub.workspace_id) as session:
        await session.execute(
            text(
                "UPDATE publications SET error_code = :c, updated_at = now() "
                "WHERE id = :id AND tenant_id = :t"
            ),
            {"c": error.code, "id": pub.id, "t": pub.tenant_id},
        )
    raise JobRetryableError(error.code)


async def _complete(
    deps: PublishingDeps,
    pub: _Pub,
    content: PublishableContent,
    receipts: list[Receipt],
    attempt: int,
    reservation_id: UUID,
) -> None:
    first = receipts[0]
    await _set_status(
        deps, pub, "published", None,
        audit_action="publication.attempt.published",
        audit_key=f"{pub.id}:{attempt}",
        extra_sql=", external_id = :ext, external_url = :url, published_at = now()",
        params={"ext": first.id, "url": first.url},
    )  # fmt: skip
    if pub.reply_to is not None:
        await _mark_reply_handled(deps, pub)
    try:
        await commit_reservation(_fresh(deps), pub.tenant_id, pub.workspace_id, reservation_id)
    except Exception:
        logger.warning("quota commit failed after publish", extra={"publication": str(pub.id)})
    try:
        await deps.content.mark_published(
            _fresh(deps),
            pub.tenant_id,
            pub.workspace_id,
            pub.asset_id,
            pub.version_id,
            actor_user_id=pub.created_by,
            idempotency_key=f"publication:{pub.id}:published",
        )
    except Exception:
        logger.warning("content mark_published failed", extra={"publication": str(pub.id)})


async def _mark_reply_handled(deps: PublishingDeps, pub: _Pub) -> None:
    """A published reply closes the engagement it answers (best effort, audited)."""
    try:
        async with _scope(deps, pub.tenant_id, pub.workspace_id) as session:
            rows = (
                await session.execute(
                    text(
                        "UPDATE social_engagements SET status = 'handled', handled_at = now(), "
                        "handled_by = :u, version = version + 1, updated_at = now() "
                        "WHERE tenant_id = :t AND workspace_id = :w AND channel_id = :c "
                        "AND reply_content_id = :a AND status = 'new' RETURNING id"
                    ),
                    {
                        "t": pub.tenant_id,
                        "w": pub.workspace_id,
                        "c": pub.connection_id,
                        "a": pub.asset_id,
                        "u": pub.created_by,
                    },
                )
            ).all()
            for found in rows:
                await write_audit_event(
                    session,
                    tenant_id=pub.tenant_id,
                    workspace_id=pub.workspace_id,
                    actor_user_id=pub.created_by,
                    action="social.engagement.handled",
                    resource_type="social_engagement",
                    resource_id=found.id,
                    idempotency_key=f"reply-published:{pub.id}"[:160],
                )
    except Exception:
        logger.warning("engagement not marked handled", extra={"publication": str(pub.id)})


# ------------------------------------------------------------------ metrics


async def collect_metrics(deps: PublishingDeps, context: JobContext) -> None:
    try:
        pid = UUID(str(context.payload["publication_id"]))
    except (KeyError, ValueError) as exc:
        raise JobPermanentError("invalid_payload") from exc
    pub = await _load(deps, context.tenant_id, context.workspace_id, pid)
    if pub is None or pub.status != "published" or not pub.receipts:
        return
    if pub.conn_status != "active":
        return
    try:
        channel = await _open_channel(deps, pub)
        metrics, provenance = await channel.metrics(Receipt.from_dict(pub.receipts[0]))
    except (UnsafeUrlError, SecretStoreError) as exc:
        raise JobPermanentError(getattr(exc, "code", "metrics_unavailable")) from exc
    except ProviderError as exc:
        if exc.kind == "auth":
            await _mark_needs_reauth(deps, pub)
            raise JobPermanentError("needs_reauth") from exc
        if exc.kind in ("transient", "rate_limited"):
            raise JobRetryableError(exc.code) from exc
        raise JobPermanentError(exc.code) from exc
    collected = datetime.now(UTC)
    provenance = {
        **provenance,
        "collected_via": "official_api",
        "external_id": pub.receipts[0]["id"],
    }
    async with _scope(deps, pub.tenant_id, pub.workspace_id) as session:
        await session.execute(
            text(
                "INSERT INTO metric_observations (id, tenant_id, workspace_id, publication_id, "
                "source, collected_at, metrics, provenance) VALUES (gen_random_uuid(), :t, :w, "
                ":p, :s, :at, CAST(:m AS jsonb), CAST(:prov AS jsonb))"
            ),
            {
                "t": pub.tenant_id,
                "w": pub.workspace_id,
                "p": pub.id,
                "s": pub.provider,
                "at": collected,
                "m": json.dumps(metrics),
                "prov": json.dumps(provenance),
            },
        )
        await write_audit_event(
            session,
            tenant_id=pub.tenant_id,
            workspace_id=pub.workspace_id,
            actor_user_id=pub.created_by,
            action="publication.metrics_collected",
            resource_type="publication",
            resource_id=pub.id,
            idempotency_key=f"{pub.id}:{collected:%Y%m%d%H%M%S}",
        )
