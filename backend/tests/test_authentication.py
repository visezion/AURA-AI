from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.core.authentication import IdentityPrincipal, OIDCVerifier, get_oidc_verifier
from app.core.config import Settings
from app.main import app

ISSUER = "https://identity.example.test/realms/aura"
AUDIENCE = "aura-api"


def _settings() -> Settings:
    return Settings(
        _env_file=None,
        oidc_enabled=True,
        oidc_issuer_url=ISSUER,
        oidc_audience=AUDIENCE,
        oidc_jwks_url=f"{ISSUER}/protocol/openid-connect/certs",
    )


def _token(private_key: rsa.RSAPrivateKey, **overrides: object) -> str:
    now = datetime.now(UTC)
    claims: dict[str, object] = {
        "iss": ISSUER,
        "aud": AUDIENCE,
        "sub": "user-123",
        "iat": now,
        "exp": now + timedelta(minutes=5),
        "email": "operator@example.test",
        "email_verified": True,
        "name": "AURA Operator",
    }
    claims.update(overrides)
    return jwt.encode(claims, private_key, algorithm="RS256", headers={"kid": "test-key"})


@pytest.mark.asyncio
async def test_oidc_verifier_accepts_a_valid_signed_token(monkeypatch) -> None:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    verifier = OIDCVerifier(_settings())
    monkeypatch.setattr(
        verifier._jwks_client,
        "get_signing_key_from_jwt",
        lambda _: SimpleNamespace(key=private_key.public_key()),
    )

    identity = await verifier.verify(_token(private_key))

    assert identity.subject == "user-123"
    assert identity.email_verified is True
    assert identity.display_name == "AURA Operator"


@pytest.mark.asyncio
async def test_oidc_verifier_rejects_wrong_audience(monkeypatch) -> None:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    verifier = OIDCVerifier(_settings())
    monkeypatch.setattr(
        verifier._jwks_client,
        "get_signing_key_from_jwt",
        lambda _: SimpleNamespace(key=private_key.public_key()),
    )

    with pytest.raises(HTTPException) as captured:
        await verifier.verify(_token(private_key, aud="another-api"))

    assert captured.value.status_code == 401


@pytest.mark.asyncio
async def test_oidc_verifier_rejects_expired_token(monkeypatch) -> None:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    verifier = OIDCVerifier(_settings())
    monkeypatch.setattr(
        verifier._jwks_client,
        "get_signing_key_from_jwt",
        lambda _: SimpleNamespace(key=private_key.public_key()),
    )

    with pytest.raises(HTTPException) as captured:
        await verifier.verify(_token(private_key, exp=datetime.now(UTC) - timedelta(minutes=2)))

    assert captured.value.status_code == 401


def test_identity_endpoint_requires_bearer_token() -> None:
    with TestClient(app) as client:
        response = client.get("/api/v1/identity/me")

    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer"


def test_identity_endpoint_exposes_identity_without_permissions() -> None:
    class FakeVerifier:
        async def verify(self, token: str) -> IdentityPrincipal:
            assert token == "valid-token"  # noqa: S105 - inert test bearer value
            return IdentityPrincipal(
                subject="user-123",
                issuer=ISSUER,
                audience=AUDIENCE,
                email="operator@example.test",
                email_verified=True,
                display_name="AURA Operator",
            )

    app.dependency_overrides[get_oidc_verifier] = lambda: FakeVerifier()
    try:
        with TestClient(app) as client:
            response = client.get(
                "/api/v1/identity/me", headers={"Authorization": "Bearer valid-token"}
            )
    finally:
        app.dependency_overrides.clear()

    assert response.status_code == 200
    assert response.json()["subject"] == "user-123"
    assert "roles" not in response.json()
    assert "permissions" not in response.json()


@pytest.mark.asyncio
async def test_oidc_verifier_surfaces_acr_and_amr_when_present(monkeypatch) -> None:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    verifier = OIDCVerifier(_settings())
    monkeypatch.setattr(
        verifier._jwks_client,
        "get_signing_key_from_jwt",
        lambda _: SimpleNamespace(key=private_key.public_key()),
    )

    with_claims = await verifier.verify(_token(private_key, acr="2", amr=["pwd", "otp", 7, ""]))
    without = await verifier.verify(_token(private_key))
    malformed = await verifier.verify(_token(private_key, acr=2, amr={"x": 1}))

    assert (with_claims.acr, with_claims.amr) == ("2", ("pwd", "otp"))
    assert (without.acr, without.amr) == (None, ())
    assert (malformed.acr, malformed.amr) == (None, ())
