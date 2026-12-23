from fastapi import APIRouter

from app.api.routes.access_tokens import router as access_tokens_router
from app.api.routes.admin import router as admin_router
from app.api.routes.admin import tenant_router as support_access_router
from app.api.routes.ai_gateway import router as ai_gateway_router
from app.api.routes.analytics import router as analytics_router
from app.api.routes.analytics_public import router as analytics_public_router
from app.api.routes.beta import admin_router as beta_admin_router
from app.api.routes.beta import public_router as beta_public_router
from app.api.routes.billing import router as billing_router
from app.api.routes.browser_session import router as browser_session_router
from app.api.routes.campaigns import router as campaigns_router
from app.api.routes.catalog import router as catalog_router
from app.api.routes.content import router as content_router
from app.api.routes.email import router as email_router
from app.api.routes.email_public import router as email_public_router
from app.api.routes.emergency_stop import router as emergency_stop_router
from app.api.routes.experiments import router as experiments_router
from app.api.routes.feedback import admin_router as feedback_admin_router
from app.api.routes.feedback import router as feedback_router
from app.api.routes.growth import router as growth_router
from app.api.routes.health import router as health_router
from app.api.routes.identity import router as identity_router
from app.api.routes.knowledge import router as knowledge_router
from app.api.routes.members import router as members_router
from app.api.routes.organizations import router as organizations_router
from app.api.routes.oversight import router as oversight_router
from app.api.routes.products import router as products_router
from app.api.routes.publishing import router as publishing_router
from app.api.routes.research import router as research_router
from app.api.routes.social import router as social_router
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
api_router.include_router(analytics_router)
api_router.include_router(analytics_public_router)
api_router.include_router(growth_router)
api_router.include_router(email_router)
api_router.include_router(email_public_router)
api_router.include_router(billing_router)
api_router.include_router(admin_router)
api_router.include_router(support_access_router)
api_router.include_router(oversight_router)
api_router.include_router(content_router)
api_router.include_router(knowledge_router)
api_router.include_router(publishing_router)
api_router.include_router(social_router)
api_router.include_router(campaigns_router)
api_router.include_router(experiments_router)
api_router.include_router(research_router)
api_router.include_router(access_tokens_router)
api_router.include_router(beta_public_router)
api_router.include_router(beta_admin_router)
api_router.include_router(feedback_router)
api_router.include_router(feedback_admin_router)
