"""Pure-ASGI middleware: request correlation + metrics, security headers, rate limiting."""

import hashlib
import logging
import re
import time
import uuid
from collections.abc import Callable
from typing import Any

from starlette.datastructures import MutableHeaders
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.cache import get_cache
from app.core.config import Settings
from app.core.logging import request_id_var
from app.core.metrics import HTTP_LATENCY, HTTP_REQUESTS, RATE_LIMITED
from app.core.ratelimit import consume, route_class

REQUEST_ID_HEADER = "x-request-id"
_VALID_REQUEST_ID = re.compile(r"^[A-Za-z0-9._\-]{8,64}$")
EXEMPT_PATHS = frozenset({"/metrics", "/api/v1/health/live", "/api/v1/health/ready"})
# Public analytics endpoints enforce their own salted per-IP/site limits (app.analytics).
EXEMPT_PREFIXES = ("/api/v1/public/", "/l/")
logger = logging.getLogger("aura.http")


def _header(scope: Scope, name: bytes) -> str | None:
    for key, value in scope["headers"]:
        if key == name:
            return value.decode("latin-1")
    return None


def client_ip(scope: Scope, *, trust_forwarded_for: bool) -> str:
    if trust_forwarded_for:
        forwarded = _header(scope, b"x-forwarded-for")
        if forwarded:
            # Rightmost entry is the one appended by our own trusted reverse proxy.
            return forwarded.split(",")[-1].strip()[:64] or "unknown"
    client = scope.get("client")
    return client[0] if client else "unknown"


ROUTE_TEMPLATE_STATE_KEY = "aura_route_template"


def record_route_template(request: Request) -> None:
    """App-wide dependency: publish the matched route template to outer middleware.

    Routing stores ``scope["route"]`` on a copied scope the outer middleware never sees, but
    ``scope["state"]`` is shared by reference across those copies.
    """
    route_path = getattr(request.scope.get("route"), "path_format", None)
    if not route_path:
        return
    # route.path_format is relative to its included router (FastAPI keeps routers nested), so
    # rebuild the prefix from the raw path, putting {name} back for any path-parameter value.
    raw = [seg for seg in request.scope.get("path", "").split("/") if seg]
    tail = [seg for seg in route_path.split("/") if seg]
    by_value = {str(v): k for k, v in (request.scope.get("path_params") or {}).items()}
    head = raw[: len(raw) - len(tail)]
    prefix = [f"{{{by_value[seg]}}}" if seg in by_value else seg for seg in head]
    template = "/" + "/".join(prefix + tail)
    request.scope.setdefault("state", {})[ROUTE_TEMPLATE_STATE_KEY] = template


def _route_template(scope: Scope) -> str:
    """Low-cardinality route label for metrics and access logs (never the raw path)."""
    recorded = (scope.get("state") or {}).get(ROUTE_TEMPLATE_STATE_KEY)
    return recorded or getattr(scope.get("route"), "path", None) or "unmatched"


class RequestContextMiddleware:
    """Honors/emits X-Request-ID, records HTTP metrics and one access log line per request."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        supplied = _header(scope, b"x-request-id")
        request_id = supplied if supplied and _VALID_REQUEST_ID.fullmatch(supplied) else None
        request_id = request_id or uuid.uuid4().hex
        token = request_id_var.set(request_id)
        started = time.perf_counter()
        status_holder = {"status": 500}
        scope.setdefault("state", {})  # shared by reference with inner scope copies

        async def send_wrapper(message: Message) -> None:
            if message["type"] == "http.response.start":
                status_holder["status"] = message["status"]
                MutableHeaders(scope=message)[REQUEST_ID_HEADER] = request_id
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        finally:
            elapsed = time.perf_counter() - started
            route = _route_template(scope)
            method = scope["method"]
            if scope["path"] != "/metrics":
                HTTP_REQUESTS.labels(method, route, str(status_holder["status"])).inc()
                HTTP_LATENCY.labels(method, route).observe(elapsed)
            logger.info(
                "request",
                extra={
                    "method": method,
                    "route": route,
                    "status": status_holder["status"],
                    "duration_ms": round(elapsed * 1000, 1),
                },
            )
            request_id_var.reset(token)


class SecurityHeadersMiddleware:
    def __init__(self, app: ASGIApp, *, production: bool) -> None:
        self.app = app
        self.production = production

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        docs = scope["path"] in {"/docs", "/openapi.json"}

        async def send_wrapper(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["X-Content-Type-Options"] = "nosniff"
                headers["X-Frame-Options"] = "DENY"
                headers["Referrer-Policy"] = "no-referrer"
                if "cross-origin-resource-policy" not in headers:
                    headers["Cross-Origin-Resource-Policy"] = "same-site"
                headers["Permissions-Policy"] = "geolocation=(), microphone=(), camera=()"
                if not docs:
                    headers["Content-Security-Policy"] = (
                        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"
                    )
                if self.production:
                    headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
            await send(message)

        await self.app(scope, receive, send_wrapper)


class RateLimitMiddleware:
    """Token bucket per client IP and route class (failure policy: app.core.ratelimit)."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        settings: Settings,
        client_factory: Callable[[], Any] = get_cache,
    ) -> None:
        self.app = app
        self.settings = settings
        self.client_factory = client_factory

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or not self.settings.rate_limit_enabled
            or scope["path"] in EXEMPT_PATHS
            or scope["path"].startswith(EXEMPT_PREFIXES)
        ):
            await self.app(scope, receive, send)
            return
        method, path = scope["method"], scope["path"]
        klass = route_class(method, path)
        ip = client_ip(scope, trust_forwarded_for=self.settings.rate_limit_trust_forwarded_for)
        subject = hashlib.sha256(ip.encode()).hexdigest()[:32]
        decision = await consume(self.client_factory(), self.settings, subject, klass, method)
        if not decision.allowed:
            reason = "backend_unavailable" if decision.degraded else "limit_exceeded"
            RATE_LIMITED.labels(klass, reason).inc()
            status = 503 if decision.degraded else 429
            response = JSONResponse(
                {
                    "detail": {
                        "code": "rate_limit_unavailable" if decision.degraded else "rate_limited"
                    }
                },
                status_code=status,
                headers={"Retry-After": str(max(1, decision.retry_after_seconds))},
            )
            await response(scope, receive, send)
            return
        await self.app(scope, receive, send)


class _BodyTooLargeError(Exception):
    pass


class BodyLimitMiddleware:
    """Rejects oversized request bodies before any handler (including unauthenticated webhook
    handlers that read the raw body) can buffer them. Enforced on Content-Length and on the
    streamed byte count, so chunked uploads cannot bypass it."""

    def __init__(self, app: ASGIApp, *, max_bytes: int) -> None:
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        declared = _header(scope, b"content-length")
        if declared is not None and (not declared.isdigit() or int(declared) > self.max_bytes):
            await self._reject(scope, receive, send)
            return
        received = 0
        started = False

        async def limited_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > self.max_bytes:
                    raise _BodyTooLargeError
            return message

        async def tracking_send(message: Message) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.app(scope, limited_receive, tracking_send)
        except _BodyTooLargeError:
            if started:
                raise
            await self._reject(scope, receive, send)

    @staticmethod
    async def _reject(scope: Scope, receive: Receive, send: Send) -> None:
        response = JSONResponse(
            {"detail": {"code": "payload_too_large"}},
            status_code=413,
            headers={"Connection": "close"},
        )
        await response(scope, receive, send)
