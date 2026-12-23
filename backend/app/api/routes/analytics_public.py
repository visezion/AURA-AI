"""Unauthenticated analytics surface.

``router`` (mounted under /api/v1 by ``api_router``): ``POST /public/collect`` and
``GET /public/aura.js``. ``redirect_router`` must be included at the application root by
``app.main`` so that ``GET /l/{slug}`` is served outside /api/v1.
"""

import hashlib
import re
from functools import lru_cache
from typing import Annotated

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.analytics.collector import (
    CollectorDeps,
    InvalidPayloadError,
    destination_with_utm,
    evaluate,
    record_click,
    resolve_link,
    store_event,
)
from app.analytics.script import TRACKING_SCRIPT
from app.core.cache import get_cache
from app.core.config import get_settings
from app.core.database import get_engine
from app.core.metrics import ANALYTICS_EVENTS
from app.core.middleware import client_ip
from app.core.ratelimit import consume

router = APIRouter(prefix="/public", tags=["analytics-public"])
redirect_router = APIRouter(tags=["analytics-public"])
SLUG_PATTERN = re.compile(r"^[A-Za-z0-9_-]{6,16}$")
OPEN_HEADERS = {"Access-Control-Allow-Origin": "*"}


@lru_cache
def _session_factory() -> async_sessionmaker:
    return async_sessionmaker(get_engine(), expire_on_commit=False)


def get_collector_deps() -> CollectorDeps:
    """Overridable in tests via ``app.dependency_overrides``."""
    return CollectorDeps(get_cache(), _session_factory(), get_settings())


Deps = Annotated[CollectorDeps, Depends(get_collector_deps)]


async def _read_body(request: Request, limit: int) -> bytes:
    declared = request.headers.get("content-length")
    if declared is not None and (not declared.isdigit() or int(declared) > limit):
        raise HTTPException(413, detail={"code": "payload_too_large"})
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            raise HTTPException(413, detail={"code": "payload_too_large"})
        chunks.append(chunk)
    return b"".join(chunks)


@router.post("/collect", status_code=202)
async def collect(request: Request, background: BackgroundTasks, deps: Deps) -> JSONResponse:
    """Accept a pageview/event. Returns 202 immediately; dropped events are still 202."""
    body = await _read_body(request, deps.settings.analytics_max_body_bytes)
    try:
        result = await evaluate(
            deps,
            raw_body=body,
            headers=request.headers,
            client_ip=client_ip(
                request.scope, trust_forwarded_for=deps.settings.rate_limit_trust_forwarded_for
            ),
        )
    except InvalidPayloadError as exc:
        raise HTTPException(422, detail={"code": str(exc)}) from exc
    if result.status == "rate_limited":
        ANALYTICS_EVENTS.labels("rate_limited").inc()
        return JSONResponse(
            {"detail": {"code": "rate_limited"}},
            status_code=429,
            headers={**OPEN_HEADERS, "Retry-After": str(max(1, result.retry_after))},
        )
    if result.record is None:
        ANALYTICS_EVENTS.labels(result.reason).inc()
        return JSONResponse({"status": "dropped"}, status_code=202, headers=OPEN_HEADERS)
    background.add_task(store_event, deps, result.record)
    return JSONResponse(
        {"status": "accepted"}, status_code=202, headers=OPEN_HEADERS, background=background
    )


@router.get("/aura.js")
async def tracking_script() -> Response:
    return Response(
        TRACKING_SCRIPT,
        media_type="application/javascript",
        headers={
            "Cache-Control": "public, max-age=3600",
            "Cross-Origin-Resource-Policy": "cross-origin",
            **OPEN_HEADERS,
        },
    )


async def _throttle_link(request: Request, deps: CollectorDeps) -> None:
    """Per-client-IP limit. /l/ is exempt from the global bucket, so it needs its own.

    Valkey outage behaviour is that of ``consume`` for safe methods: fail open, so redirects keep
    working while the cache is down.
    """
    settings = deps.settings
    if not settings.rate_limit_enabled:
        return
    ip = client_ip(request.scope, trust_forwarded_for=settings.rate_limit_trust_forwarded_for)
    subject = "link-" + hashlib.sha256(ip.encode()).hexdigest()[:32]
    decision = await consume(deps.redis, settings, subject, "public", "GET")
    if not decision.allowed:
        raise HTTPException(
            429,
            detail={"code": "rate_limited"},
            headers={"Retry-After": str(max(1, decision.retry_after_seconds))},
        )


@redirect_router.api_route("/l/{slug}", methods=["GET", "HEAD"], include_in_schema=False)
async def follow_tracked_link(
    slug: str, request: Request, background: BackgroundTasks, deps: Deps
) -> Response:
    """First-party 302 redirect that records one anonymous click (never blocks the redirect)."""
    if not SLUG_PATTERN.fullmatch(slug):
        raise HTTPException(404, detail={"code": "link_not_found"})
    await _throttle_link(request, deps)
    try:
        target = await resolve_link(deps, slug)
    except Exception as exc:
        raise HTTPException(503, detail={"code": "link_unavailable"}) from exc
    if target is None:
        raise HTTPException(404, detail={"code": "link_not_found"})
    if request.method == "GET":
        background.add_task(
            record_click,
            deps,
            target,
            request.headers,
            client_ip(
                request.scope, trust_forwarded_for=deps.settings.rate_limit_trust_forwarded_for
            ),
        )
    return RedirectResponse(
        destination_with_utm(target),
        status_code=302,
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
        background=background,
    )
