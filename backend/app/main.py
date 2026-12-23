from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.router import api_router
from app.api.routes.analytics_public import redirect_router as analytics_redirect_router
from app.api.routes.mcp import router as mcp_router
from app.api.routes.metrics import router as metrics_router
from app.core.authorization import AuthorizationDeniedError
from app.core.browser_session import SessionCookieAliasMiddleware
from app.core.cache import close_cache
from app.core.config import get_settings
from app.core.database import close_engine
from app.core.entitlements import EntitlementDeniedError, IdempotencyConflictError
from app.core.lifecycle import LifecycleError
from app.core.logging import configure_logging
from app.core.middleware import (
    BodyLimitMiddleware,
    RateLimitMiddleware,
    RequestContextMiddleware,
    SecurityHeadersMiddleware,
    record_route_template,
)
from app.email.errors import EmailError


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    yield
    await close_cache()
    await close_engine()


settings = get_settings()
configure_logging(settings.log_level, json_logs=settings.log_json)
app = FastAPI(
    title=settings.app_name,
    version="0.1.0",
    docs_url="/docs" if settings.environment != "production" else None,
    redoc_url=None,
    lifespan=lifespan,
    # Publishes the matched route template to the access log / metrics middleware.
    dependencies=[Depends(record_route_template)],
)
# Added innermost-first: rate limit -> CORS -> security headers -> request context (outermost).
app.add_middleware(RateLimitMiddleware, settings=settings)
app.add_middleware(BodyLimitMiddleware, max_bytes=settings.max_request_body_bytes)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    expose_headers=["X-Request-ID", "Retry-After"],
    allow_headers=[
        "Accept",
        "Authorization",
        "Content-Type",
        "Idempotency-Key",
        "X-CSRF-Token",
        "X-Request-ID",
    ],
)
app.add_middleware(SessionCookieAliasMiddleware, production=settings.environment == "production")
app.add_middleware(SecurityHeadersMiddleware, production=settings.environment == "production")
app.add_middleware(RequestContextMiddleware)
app.include_router(api_router)
app.include_router(metrics_router)
app.include_router(mcp_router)
app.include_router(analytics_redirect_router)


def _error(status_code: int, code: str) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={"detail": {"code": code}})


@app.exception_handler(RequestValidationError)
async def validation_error_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
    # Same shape as FastAPI's default, minus the rejected input: a malformed request must never
    # echo submitted values back (write-only fields such as provider API keys).
    errors = [
        {"type": e.get("type"), "loc": list(e.get("loc", ())), "msg": e.get("msg")}
        for e in exc.errors()
    ]
    return JSONResponse(status_code=422, content={"detail": errors})


@app.exception_handler(LifecycleError)
async def lifecycle_error_handler(_: Request, exc: LifecycleError) -> JSONResponse:
    return _error(exc.status_code, exc.code)


@app.exception_handler(EmailError)
async def email_error_handler(_: Request, exc: EmailError) -> JSONResponse:
    return _error(exc.status_code, exc.code)


@app.exception_handler(AuthorizationDeniedError)
async def authorization_denied_handler(_: Request, __: AuthorizationDeniedError) -> JSONResponse:
    return _error(403, "access_denied")


@app.exception_handler(EntitlementDeniedError)
async def entitlement_denied_handler(_: Request, exc: EntitlementDeniedError) -> JSONResponse:
    return _error(403, exc.code)


@app.exception_handler(IdempotencyConflictError)
async def idempotency_conflict_handler(_: Request, __: IdempotencyConflictError) -> JSONResponse:
    return _error(409, "idempotency_conflict")


@app.get("/", include_in_schema=False)
async def root() -> dict[str, str]:
    return {"service": "AURA AI", "status": "foundation"}
