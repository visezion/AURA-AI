from collections.abc import Awaitable, Callable
from typing import Annotated

from fastapi import Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.admin.service import AdminContext, resolve_admin
from app.api.deps import Identity
from app.core.authorization import AuthorizationDeniedError
from app.core.config import Settings, get_settings
from app.core.database import get_database_session
from app.core.lifecycle import LifecycleError


def require_platform_admin(minimum: str = "readonly") -> Callable[..., Awaitable[AdminContext]]:
    """Dependency factory: 404 when platform administration is off, 403 for non-admins.

    Admin rights live in ``platform_admins`` and are granted only through the operator CLI;
    nothing a tenant user or token claim says can create one.
    """

    async def dependency(
        identity: Identity,
        session: Annotated[AsyncSession, Depends(get_database_session)],
        settings: Annotated[Settings, Depends(get_settings)],
    ) -> AdminContext:
        if not settings.platform_admin_enabled:
            raise LifecycleError("admin_disabled", 404)
        admin = await resolve_admin(session, identity)
        if admin is None or not admin.allows(minimum):
            raise AuthorizationDeniedError
        return admin

    return dependency
