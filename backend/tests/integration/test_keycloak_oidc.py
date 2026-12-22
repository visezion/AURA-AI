import os

import httpx
import pytest

from app.core.authentication import OIDCVerifier
from app.core.config import Settings

ISSUER = os.getenv("AURA_TEST_OIDC_ISSUER")
AUDIENCE = os.getenv("AURA_TEST_OIDC_AUDIENCE")
JWKS_URL = os.getenv("AURA_TEST_OIDC_JWKS_URL")
TOKEN_URL = os.getenv("AURA_TEST_OIDC_TOKEN_URL")
CLIENT_ID = os.getenv("AURA_TEST_OIDC_CLIENT_ID")
CLIENT_SECRET = os.getenv("AURA_TEST_OIDC_CLIENT_SECRET")

pytestmark = pytest.mark.skipif(
    not all((ISSUER, AUDIENCE, JWKS_URL, TOKEN_URL, CLIENT_ID, CLIENT_SECRET)),
    reason="live Keycloak test configuration is unavailable",
)


@pytest.mark.asyncio
async def test_keycloak_issued_token_passes_aura_verification() -> None:
    async with httpx.AsyncClient(timeout=10) as client:
        response = await client.post(
            TOKEN_URL,
            data={
                "grant_type": "client_credentials",
                "client_id": CLIENT_ID,
                "client_secret": CLIENT_SECRET,
            },
        )
    response.raise_for_status()
    token = response.json()["access_token"]

    verifier = OIDCVerifier(
        Settings(
            _env_file=None,
            oidc_enabled=True,
            oidc_issuer_url=ISSUER,
            oidc_audience=AUDIENCE,
            oidc_jwks_url=JWKS_URL,
        )
    )
    identity = await verifier.verify(token)

    assert identity.subject
    assert identity.issuer == ISSUER
    assert AUDIENCE in identity.audience
