import pytest
from pydantic import ValidationError

from app.core.config import DeploymentModel, Settings


def test_safe_self_hosted_feature_defaults() -> None:
    settings = Settings(_env_file=None)

    assert settings.deployment_model is DeploymentModel.SELF_HOSTED
    assert settings.public_registration_enabled is False
    assert settings.billing_enabled is False


def test_cloud_saas_profile_is_explicit(monkeypatch) -> None:
    monkeypatch.setenv("AURA_DEPLOYMENT_MODEL", "cloud_saas")
    monkeypatch.setenv("AURA_PUBLIC_REGISTRATION_ENABLED", "true")

    settings = Settings(_env_file=None)

    assert settings.deployment_model is DeploymentModel.CLOUD_SAAS
    assert settings.public_registration_enabled is True


def test_unknown_deployment_profile_is_rejected(monkeypatch) -> None:
    monkeypatch.setenv("AURA_DEPLOYMENT_MODEL", "unrestricted")

    with pytest.raises(ValidationError):
        Settings(_env_file=None)
