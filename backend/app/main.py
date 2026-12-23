from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.router import api_router
from app.core.authorization import AuthorizationDeniedError
from app.core.browser_session import SessionCookieAliasMiddleware
from app.core.cache import close_cache
from app.core.config import get_settings
from app.core.database import close_engine
from app.core.entitlements import EntitlementDeniedError, IdempotencyConflictError
from app.core.lifecycle import LifecycleError


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    yield
    await close_cache()
    await close_engine()


settings = get_settings()
app = FastAPI(
    title=settings.app_name,
    version="0.1.0",
    docs_url="/docs" if settings.environment != "production" else None,
    redoc_url=None,
    lifespan=lifespan,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    allow_headers=["Accept", "Authorization", "Content-Type", "Idempotency-Key", "X-CSRF-Token"],
)
app.add_middleware(SessionCookieAliasMiddleware, production=settings.environment == "production")
app.include_router(api_router)


def _error(status_code: int, code: str) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={"detail": {"code": code}})


@app.exception_handler(LifecycleError)
async def lifecycle_error_handler(_: Request, exc: LifecycleError) -> JSONResponse:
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
