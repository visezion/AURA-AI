import base64
import hashlib
import json
import secrets
import time
from typing import Any
from urllib.parse import urlencode

import httpx
from fastapi import HTTPException
from redis.asyncio import Redis
from redis.exceptions import RedisError

from app.core.authentication import IdentityPrincipal, OIDCVerifier
from app.core.config import Settings
from app.core.security_events import RequestContext, SecurityEventRecorder

COOKIE_NAME = "aura_session"
HOST_COOKIE_NAME = "__Host-aura_session"
STATE_TTL = 300
TOUCH_INTERVAL = 30


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _challenge(verifier: str) -> str:
    return (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    )


def _identity_key(issuer: str, subject: str) -> str:
    return f"browser-sessions:{_digest(f'{issuer}\x1f{subject}')}"


def _unavailable() -> HTTPException:
    return HTTPException(503, detail={"code": "session_store_unavailable"})


def cookie_secure(settings: Settings) -> bool:
    if settings.browser_session_cookie_secure is not None:
        return settings.browser_session_cookie_secure
    return settings.environment == "production"


def session_cookie_name(settings: Settings) -> str:
    """Production uses the __Host- prefix; the alias middleware maps it to COOKIE_NAME."""
    return HOST_COOKIE_NAME if settings.environment == "production" else COOKIE_NAME


def session_cookie_path(settings: Settings) -> str:
    # The __Host- prefix requires Path=/.
    return "/" if settings.environment == "production" else "/api/v1"


class SessionCookieAliasMiddleware:
    """Expose the production __Host- session cookie to handlers under its logical name.

    A plain `aura_session` cookie sent by the client is dropped in production because only the
    __Host- variant is bound to the exact host and cannot be planted by a sibling subdomain.
    """

    def __init__(self, app: Any, *, production: bool) -> None:
        self.app = app
        self.production = production

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if self.production and scope["type"] in ("http", "websocket"):
            headers = []
            for name, value in scope["headers"]:
                if name == b"cookie":
                    pairs = [part.strip() for part in value.decode("latin-1").split(";")]
                    kept = [p for p in pairs if not p.startswith(f"{COOKIE_NAME}=")]
                    kept = [
                        COOKIE_NAME + p[len(HOST_COOKIE_NAME) :]
                        if p.startswith(f"{HOST_COOKIE_NAME}=")
                        else p
                        for p in kept
                    ]
                    value = "; ".join(p for p in kept if p).encode("latin-1")
                headers.append((name, value))
            scope = {**scope, "headers": headers}
        await self.app(scope, receive, send)


class BrowserSessionService:
    def __init__(
        self,
        settings: Settings,
        cache: Redis,
        verifier: OIDCVerifier,
        events: SecurityEventRecorder | None = None,
    ) -> None:
        self.settings = settings
        self.cache = cache
        self.verifier = verifier
        self.events = events

    def _configured(self) -> None:
        if not all(
            (
                self.settings.browser_oidc_client_id,
                self.settings.browser_oidc_client_secret,
                self.settings.browser_oidc_authorize_url,
                self.settings.browser_oidc_token_url,
                self.settings.browser_oidc_redirect_uri,
                self.settings.browser_post_login_url,
            )
        ):
            raise HTTPException(503, detail={"code": "browser_login_unavailable"})

    async def _record(self, *args: Any, **kwargs: Any) -> None:
        if self.events is not None:
            await self.events.record(*args, **kwargs)

    async def enforce_rate_limit(self, scope: str, context: RequestContext) -> None:
        """Fixed-window counter per source network; fail closed in production."""
        key = f"rate:{scope}:{_digest(context.ip_prefix or 'unknown')}"
        try:
            count = await self.cache.incr(key)
            if count == 1:
                await self.cache.expire(key, self.settings.browser_login_rate_window_seconds)
        except RedisError as exc:
            if self.settings.environment == "production":
                raise HTTPException(503, detail={"code": "rate_limit_unavailable"}) from exc
            return
        if count > self.settings.browser_login_rate_limit:
            raise HTTPException(
                429,
                detail={"code": "rate_limited"},
                headers={"Retry-After": str(self.settings.browser_login_rate_window_seconds)},
            )

    async def start(self) -> str:
        self._configured()
        state = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(48)
        nonce = secrets.token_urlsafe(32)
        try:
            await self.cache.set(
                f"oidc-state:{_digest(state)}",
                json.dumps({"verifier": verifier, "nonce": nonce}),
                ex=STATE_TTL,
                nx=True,
            )
        except RedisError as exc:
            raise _unavailable() from exc
        parameters = {
            "response_type": "code",
            "client_id": self.settings.browser_oidc_client_id,
            "redirect_uri": self.settings.browser_oidc_redirect_uri,
            "scope": "openid",
            "state": state,
            "nonce": nonce,
            "code_challenge": _challenge(verifier),
            "code_challenge_method": "S256",
        }
        return f"{self.settings.browser_oidc_authorize_url}?{urlencode(parameters)}"

    async def sign_in_failed(self, context: RequestContext | None, reason: str) -> None:
        if context is not None:
            await self._record("sign_in_failed", "failure", context, reason=reason)

    async def complete(
        self,
        state: str,
        code: str,
        context: RequestContext | None = None,
        previous_session_id: str | None = None,
    ) -> str:
        self._configured()
        try:
            stored = await self.cache.getdel(f"oidc-state:{_digest(state)}")
        except RedisError as exc:
            raise _unavailable() from exc
        if not stored:
            await self.sign_in_failed(context, "invalid_state")
            raise HTTPException(400, detail={"code": "invalid_login_state"})
        try:
            pending = json.loads(stored)
            verifier, nonce = pending["verifier"], pending["nonce"]
        except (ValueError, KeyError, TypeError) as exc:
            await self.sign_in_failed(context, "invalid_state")
            raise HTTPException(400, detail={"code": "invalid_login_state"}) from exc
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                result = await client.post(
                    str(self.settings.browser_oidc_token_url),
                    data={
                        "grant_type": "authorization_code",
                        "code": code,
                        "redirect_uri": self.settings.browser_oidc_redirect_uri,
                        "client_id": self.settings.browser_oidc_client_id,
                        "client_secret": self.settings.browser_oidc_client_secret,
                        "code_verifier": verifier,
                    },
                )
            result.raise_for_status()
            body = result.json()
            identity = await self.verifier.verify(body["access_token"])
            id_subject = await self.verifier.verify_id_token(
                body["id_token"],
                client_id=str(self.settings.browser_oidc_client_id),
                nonce=nonce,
            )
            if not secrets.compare_digest(id_subject, identity.subject):
                raise ValueError("subject mismatch")
        except HTTPException as exc:
            await self.sign_in_failed(context, "token_invalid")
            raise HTTPException(401, detail={"code": "login_failed"}) from exc
        except (httpx.HTTPError, KeyError, TypeError, ValueError) as exc:
            await self.sign_in_failed(context, "token_exchange_failed")
            raise HTTPException(401, detail={"code": "login_failed"}) from exc

        if self.events is not None and context is not None:
            try:
                await self.events.provision_and_record_sign_in(identity, context)
            except Exception as exc:  # fail closed: no session without provisioning and audit
                raise HTTPException(503, detail={"code": "login_unavailable"}) from exc

        # Rotation: a new identifier is always issued and any presented one is revoked.
        if previous_session_id:
            await self._revoke_one(previous_session_id, context, "rotated")
        session_id = secrets.token_urlsafe(32)
        csrf_token = secrets.token_urlsafe(32)
        now = time.time()
        digest = _digest(session_id)
        index = _identity_key(identity.issuer, identity.subject)
        try:
            await self.cache.set(
                f"browser-session:{digest}",
                json.dumps(
                    {
                        "identity": identity.model_dump(),
                        "csrf_token": csrf_token,
                        "created_at": now,
                        "last_seen": now,
                    }
                ),
                ex=self.settings.browser_session_absolute_seconds,
                nx=True,
            )
            await self.cache.zadd(index, {digest: now})
            await self.cache.expire(index, self.settings.browser_session_absolute_seconds)
            await self._enforce_cap(index, identity, now, context)
        except RedisError as exc:
            raise _unavailable() from exc
        return session_id

    async def _enforce_cap(
        self, index: str, identity: IdentityPrincipal, now: float, context: RequestContext | None
    ) -> None:
        await self.cache.zremrangebyscore(
            index, "-inf", now - self.settings.browser_session_absolute_seconds
        )
        total = await self.cache.zcard(index)
        excess = total - self.settings.browser_session_max_per_identity
        if excess <= 0:
            return
        for digest in await self.cache.zrange(index, 0, excess - 1):
            await self.cache.delete(f"browser-session:{digest}")
            await self.cache.zrem(index, digest)
            if context is not None:
                await self._record(
                    "session_revoked", "success", context, reason="session_cap", identity=identity
                )

    async def _load(self, session_id: str) -> tuple[dict[str, Any], str]:
        digest = _digest(session_id)
        try:
            payload = await self.cache.get(f"browser-session:{digest}")
        except RedisError as exc:
            raise _unavailable() from exc
        if not payload:
            raise HTTPException(401, detail={"code": "session_expired"})
        return json.loads(payload), digest

    async def session_data(
        self, session_id: str | None, context: RequestContext | None = None
    ) -> tuple[IdentityPrincipal, str]:
        if not session_id:
            raise HTTPException(401, detail={"code": "session_required"})
        data, digest = await self._load(session_id)
        identity = IdentityPrincipal.model_validate(data["identity"])
        now = time.time()
        absolute = self.settings.browser_session_absolute_seconds
        idle = self.settings.browser_session_idle_seconds
        # Missing timestamps are treated as expired: fail closed on unknown state.
        created = float(data.get("created_at", 0))
        last_seen = float(data.get("last_seen", 0))
        reason = (
            "absolute_timeout"
            if now - created > absolute
            else "idle_timeout"
            if now - last_seen > idle
            else None
        )
        if reason:
            await self._drop(digest, identity)
            if context is not None:
                await self._record(
                    "session_expired", "success", context, reason=reason, identity=identity
                )
            raise HTTPException(401, detail={"code": "session_expired"})
        if now - last_seen > TOUCH_INTERVAL:
            data["last_seen"] = now
            try:
                # XX + KEEPTTL: never resurrect a revoked session or extend the absolute limit.
                await self.cache.set(
                    f"browser-session:{digest}", json.dumps(data), xx=True, keepttl=True
                )
            except RedisError as exc:
                raise _unavailable() from exc
        return identity, data["csrf_token"]

    async def identity(self, session_id: str | None) -> IdentityPrincipal:
        identity, _ = await self.session_data(session_id)
        return identity

    async def _drop(self, digest: str, identity: IdentityPrincipal) -> None:
        try:
            await self.cache.delete(f"browser-session:{digest}")
            await self.cache.zrem(_identity_key(identity.issuer, identity.subject), digest)
        except RedisError as exc:
            raise _unavailable() from exc

    async def _revoke_one(
        self, session_id: str, context: RequestContext | None, reason: str
    ) -> IdentityPrincipal | None:
        digest = _digest(session_id)
        try:
            payload = await self.cache.get(f"browser-session:{digest}")
        except RedisError as exc:
            raise _unavailable() from exc
        if not payload:
            return None
        identity = IdentityPrincipal.model_validate(json.loads(payload)["identity"])
        await self._drop(digest, identity)
        if context is not None and reason != "logout":
            await self._record(
                "session_revoked", "success", context, reason=reason, identity=identity
            )
        return identity

    async def logout(self, session_id: str | None, context: RequestContext | None = None) -> None:
        if not session_id:
            return
        identity = await self._revoke_one(session_id, context, "logout")
        if identity is not None and context is not None:
            await self._record("sign_out", "success", context, identity=identity)

    async def revoke_all(
        self, session_id: str | None, context: RequestContext | None = None
    ) -> int:
        """Revoke every session of the caller's identity, including the presented one."""
        identity, _ = await self.session_data(session_id)
        index = _identity_key(identity.issuer, identity.subject)
        try:
            digests = set(await self.cache.zrange(index, 0, -1))
            digests.add(_digest(session_id or ""))
            for digest in digests:
                await self.cache.delete(f"browser-session:{digest}")
            await self.cache.delete(index)
        except RedisError as exc:
            raise _unavailable() from exc
        if context is not None:
            for _ in digests:
                await self._record(
                    "session_revoked",
                    "success",
                    context,
                    reason="user_revoke_all",
                    identity=identity,
                )
        return len(digests)
