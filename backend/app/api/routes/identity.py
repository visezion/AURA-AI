from typing import Annotated

from fastapi import APIRouter, Depends

from app.core.authentication import IdentityPrincipal, get_current_identity

router = APIRouter(prefix="/identity", tags=["identity"])


@router.get("/me", response_model=IdentityPrincipal)
async def read_current_identity(
    identity: Annotated[IdentityPrincipal, Depends(get_current_identity)],
) -> IdentityPrincipal:
    """Return verified identity claims, never tenant roles or permissions."""
    return identity
