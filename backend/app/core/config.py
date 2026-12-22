from enum import StrEnum
from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class DeploymentModel(StrEnum):
    CLOUD_SAAS = "cloud_saas"
    SELF_HOSTED = "self_hosted"
    PRIVATE_ENTERPRISE = "private_enterprise"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="AURA_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "AURA AI"
    environment: str = "development"
    deployment_model: DeploymentModel = DeploymentModel.SELF_HOSTED
    public_registration_enabled: bool = False
    billing_enabled: bool = False
    log_level: str = "INFO"
    api_host: str = "0.0.0.0"  # noqa: S104 - container binding is intentional
    api_port: int = 8000
    database_url: str = "postgresql+asyncpg://aura:aura-development-only@db:5432/aura"
    valkey_url: str = "redis://valkey:6379/0"
    cors_origins: list[str] = Field(
        default_factory=lambda: ["http://localhost:5173", "http://localhost:8080"]
    )


@lru_cache
def get_settings() -> Settings:
    return Settings()
