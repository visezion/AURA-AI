from fastapi import APIRouter

from app.api.routes.admin import router as admin_router
from app.api.routes.admin import tenant_router as support_access_router
from app.api.routes.ai_gateway import router as ai_gateway_router
from app.api.routes.billing import router as billing_router
from app.api.routes.browser_session import router as browser_session_router
from app.api.routes.catalog import router as catalog_router
from app.api.routes.emergency_stop import router as emergency_stop_router
from app.api.routes.health import router as health_router
from app.api.routes.identity import router as identity_router
from app.api.routes.members import router as members_router
from app.api.routes.organizations import router as organizations_router
from app.api.routes.products import router as products_router
from app.api.routes.workspaces import router as workspaces_router

api_router = APIRouter(prefix="/api/v1")
api_router.include_router(health_router)
api_router.include_router(browser_session_router)
api_router.include_router(catalog_router)
api_router.include_router(identity_router)
api_router.include_router(products_router)
api_router.include_router(organizations_router)
api_router.include_router(workspaces_router)
api_router.include_router(members_router)
api_router.include_router(ai_gateway_router)
api_router.include_router(emergency_stop_router)
api_router.include_router(billing_router)
api_router.include_router(admin_router)
api_router.include_router(support_access_router)
