from fastapi import APIRouter

from app.api.routes.browser_session import router as browser_session_router
from app.api.routes.catalog import router as catalog_router
from app.api.routes.emergency_stop import router as emergency_stop_router
from app.api.routes.health import router as health_router
from app.api.routes.identity import router as identity_router
from app.api.routes.products import router as products_router

api_router = APIRouter(prefix="/api/v1")
api_router.include_router(health_router)
api_router.include_router(browser_session_router)
api_router.include_router(catalog_router)
api_router.include_router(identity_router)
api_router.include_router(products_router)
api_router.include_router(emergency_stop_router)
