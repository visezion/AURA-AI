import asyncio
import secrets
from functools import lru_cache
from typing import Annotated, Any
from uuid import UUID

import jwt
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from jwt import InvalidTokenError, PyJWKClient, PyJWKClientError
from pydantic import BaseModel, ConfigDict

from app.core.config import Settings, get_settings


class IdentityPrincipal(BaseModel):
    """Verified external identity only; it contains no application permissions."""

    model_config = ConfigDict(frozen=True)

    subject: str
    issuer: str
    audience: str | list[str]
    email: str | None = None
    email_verified: bool = False
    display_name: str | None = None
    # Authentication context as asserted by the identity provider (informational; Keycloak only
    # emits ``acr``, and ``amr`` when an Authentication Method Reference mapper is configured).
    acr: str | None = None
    amr: tuple[str, ...] = ()
    # Set only for personal access tokens (see app.core.access_tokens). The principal then acts as
    # the creating user, capped by the token's workspace, role and scopes.
    token_id: UUID | None = None
    token_name: str | None = None
    token_role: str | None = None
    token_scopes: tuple[str, ...] = ()
    token_tenant_id: UUID | None = None
    token_workspace_id: UUID | None = None


class OIDCVerifier:
    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._jwks_client = (
            PyJWKClient(settings.oidc_jwks_url, cache_jwk_set=True, lifespan=300)
            if settings.oidc_jwks_url
            else None
        )

    async def verify(self, token: str) -> IdentityPrincipal:
        if not self._settings.oidc_enabled or self._jwks_client is None:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={"code": "authentication_unavailable"},
            )

        try:
            signing_key = await asyncio.to_thread(self._jwks_client.get_signing_key_from_jwt, token)
            claims: dict[str, Any] = jwt.decode(
                token,
                signing_key.key,
                algorithms=self._settings.oidc_algorithms,
                audience=self._settings.oidc_audience,
                issuer=self._settings.oidc_issuer_url,
                leeway=self._settings.oidc_clock_skew_seconds,
                options={"require": ["exp", "iat", "iss", "aud", "sub"]},
            )
        except (InvalidTokenError, PyJWKClientError, ValueError) as exc:
            raise _invalid_token() from exc

        subject = claims.get("sub")
        if not isinstance(subject, str) or not subject.strip():
            raise _invalid_token()

        email = claims.get("email")
        display_name = claims.get("name") or claims.get("preferred_username")
        return IdentityPrincipal(
            subject=subject,
            issuer=claims["iss"],
            audience=claims["aud"],
            email=email if isinstance(email, str) else None,
            email_verified=claims.get("email_verified") is True,
            display_name=display_name if isinstance(display_name, str) else None,
            acr=_claim_text(claims.get("acr")),
            amr=_claim_methods(claims.get("amr")),
        )

    async def verify_id_token(self, token: str, *, client_id: str, nonce: str) -> str:
        """Validate an OIDC ID token for the browser client and return its subject."""
        if not self._settings.oidc_enabled or self._jwks_client is None:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={"code": "authentication_unavailable"},
            )
        try:
            signing_key = await asyncio.to_thread(self._jwks_client.get_signing_key_from_jwt, token)
            claims: dict[str, Any] = jwt.decode(
                token,
                signing_key.key,
                algorithms=self._settings.oidc_algorithms,
                audience=client_id,
                issuer=self._settings.oidc_issuer_url,
                leeway=self._settings.oidc_clock_skew_seconds,
                options={"require": ["exp", "iat", "iss", "aud", "sub", "nonce"]},
            )
        except (InvalidTokenError, PyJWKClientError, ValueError) as exc:
            raise _invalid_token() from exc
        supplied = claims.get("nonce")
        subject = claims.get("sub")
        if (
            not isinstance(supplied, str)
            or not secrets.compare_digest(supplied, nonce)
            or not isinstance(subject, str)
            or not subject.strip()
        ):
            raise _invalid_token()
        return subject


def _claim_text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _claim_methods(value: object) -> tuple[str, ...]:
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        return ()
    return tuple(item for item in value if isinstance(item, str) and item)


def _invalid_token() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail={"code": "invalid_access_token"},
        headers={"WWW-Authenticate": "Bearer"},
    )


@lru_cache
def get_oidc_verifier() -> OIDCVerifier:
    return OIDCVerifier(get_settings())


bearer_scheme = HTTPBearer(auto_error=False)


async def get_current_identity(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer_scheme)],
    verifier: Annotated[OIDCVerifier, Depends(get_oidc_verifier)],
) -> IdentityPrincipal:
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise _invalid_token()
    return await verifier.verify(credentials.credentials)
