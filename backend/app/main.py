from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.router import api_router
from app.api.routes.metrics import router as metrics_router
from app.core.cache import close_cache
from app.core.config import get_settings
from app.core.database import close_engine
from app.core.logging import configure_logging
from app.core.middleware import (
    RateLimitMiddleware,
    RequestContextMiddleware,
    SecurityHeadersMiddleware,
)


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
)
# Added innermost-first: rate limit -> CORS -> security headers -> request context (outermost).
app.add_middleware(RateLimitMiddleware, settings=settings)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE"],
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
app.add_middleware(SecurityHeadersMiddleware, production=settings.environment == "production")
app.add_middleware(RequestContextMiddleware)
app.include_router(api_router)
app.include_router(metrics_router)


@app.get("/", include_in_schema=False)
async def root() -> dict[str, str]:
    return {"service": "AURA AI", "status": "foundation"}
