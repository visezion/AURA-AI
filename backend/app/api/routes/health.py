from typing import Literal

from fastapi import APIRouter, Response, status
from pydantic import BaseModel
from sqlalchemy import text

from app.core.cache import get_cache
from app.core.database import get_engine

router = APIRouter(prefix="/health", tags=["health"])


class ComponentHealth(BaseModel):
    status: Literal["up", "down"]


class HealthResponse(BaseModel):
    status: Literal["ok", "degraded"]
    service: str = "aura-api"
    components: dict[str, ComponentHealth] | None = None


async def database_is_ready() -> bool:
    try:
        async with get_engine().connect() as connection:
            await connection.execute(text("SELECT 1"))
        return True
    except Exception:  # boundary converts infrastructure failures to health state
        return False


async def cache_is_ready() -> bool:
    try:
        return bool(await get_cache().ping())
    except Exception:  # boundary converts infrastructure failures to health state
        return False


@router.get("/live", response_model=HealthResponse)
async def liveness() -> HealthResponse:
    return HealthResponse(status="ok")


@router.get("/ready", response_model=HealthResponse)
async def readiness(response: Response) -> HealthResponse:
    database_up = await database_is_ready()
    cache_up = await cache_is_ready()
    ready = database_up and cache_up
    if not ready:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return HealthResponse(
        status="ok" if ready else "degraded",
        components={
            "database": ComponentHealth(status="up" if database_up else "down"),
            "cache": ComponentHealth(status="up" if cache_up else "down"),
        },
    )
