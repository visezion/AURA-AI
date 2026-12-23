from enum import StrEnum
from functools import lru_cache
from urllib.parse import urlparse

from pydantic import Field, model_validator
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
    bootstrap_allowed: bool = False
    default_plan_code: str = "community"
    log_level: str = "INFO"
    api_host: str = "0.0.0.0"  # noqa: S104 - container binding is intentional
    api_port: int = 8000
    database_url: str = "postgresql+asyncpg://aura:aura-development-only@db:5432/aura"
    valkey_url: str = "redis://valkey:6379/0"
    oidc_enabled: bool = False
    oidc_issuer_url: str | None = None
    oidc_audience: str | None = None
    oidc_jwks_url: str | None = None
    oidc_algorithms: list[str] = Field(default_factory=lambda: ["RS256"])
    oidc_clock_skew_seconds: int = Field(default=30, ge=0, le=300)
    browser_oidc_client_id: str | None = None
    browser_oidc_client_secret: str | None = None
    browser_oidc_authorize_url: str | None = None
    browser_oidc_token_url: str | None = None
    browser_oidc_redirect_uri: str | None = None
    browser_post_login_url: str | None = None
    browser_session_idle_seconds: int = Field(default=1800, ge=60, le=86400)
    browser_session_absolute_seconds: int = Field(default=28800, ge=300, le=2592000)
    browser_session_max_per_identity: int = Field(default=5, ge=1, le=50)
    browser_session_cookie_secure: bool | None = None
    browser_login_rate_limit: int = Field(default=20, ge=1, le=10000)
    browser_login_rate_window_seconds: int = Field(default=60, ge=1, le=3600)
    ai_allow_private_provider_hosts: bool | None = None
    ai_allow_fake_connector: bool | None = None
    ai_credential_env_prefixes: list[str] = Field(default_factory=lambda: ["AURA_AI_KEY_"])
    ai_connect_timeout_seconds: float = Field(default=5.0, gt=0, le=60)
    ai_request_timeout_seconds: float = Field(default=120.0, gt=0, le=900)
    ai_max_retries: int = Field(default=2, ge=0, le=5)
    ai_max_failover_providers: int = Field(default=3, ge=1, le=10)
    ai_circuit_failure_threshold: int = Field(default=5, ge=1, le=100)
    ai_circuit_open_seconds: int = Field(default=30, ge=1, le=3600)
    ai_allowance_max_age_seconds: int = Field(default=3600, ge=60, le=604800)
    cors_origins: list[str] = Field(
        default_factory=lambda: [
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://localhost:8080",
        ]
    )

    @property
    def ai_private_hosts_allowed(self) -> bool:
        if self.ai_allow_private_provider_hosts is not None:
            return self.ai_allow_private_provider_hosts
        return self.deployment_model is not DeploymentModel.CLOUD_SAAS

    @property
    def ai_fake_connector_allowed(self) -> bool:
        if self.ai_allow_fake_connector is not None:
            return self.ai_allow_fake_connector
        return self.environment != "production"

    @model_validator(mode="after")
    def validate_oidc_configuration(self) -> Settings:
        if self.oidc_enabled and not all(
            (self.oidc_issuer_url, self.oidc_audience, self.oidc_jwks_url)
        ):
            raise ValueError(
                "OIDC requires issuer URL, audience and JWKS URL when authentication is enabled"
            )
        if not self.oidc_algorithms or any(
            algorithm != "RS256" for algorithm in self.oidc_algorithms
        ):
            raise ValueError("only the explicitly supported RS256 OIDC algorithm is allowed")
        if self.oidc_enabled and self.environment == "production":
            for field_name, url in (
                ("issuer", self.oidc_issuer_url),
                ("JWKS", self.oidc_jwks_url),
            ):
                if urlparse(url or "").scheme != "https":
                    raise ValueError(f"production OIDC {field_name} URL must use HTTPS")
        browser_values = (
            self.browser_oidc_client_id,
            self.browser_oidc_client_secret,
            self.browser_oidc_authorize_url,
            self.browser_oidc_token_url,
            self.browser_oidc_redirect_uri,
            self.browser_post_login_url,
        )
        if any(browser_values):
            if not self.oidc_enabled or not all(browser_values):
                raise ValueError("browser OIDC requires enabled OIDC and complete configuration")
            if self.environment == "production" and any(
                urlparse(value or "").scheme != "https" for value in browser_values[2:]
            ):
                raise ValueError("production browser OIDC URLs must use HTTPS")
            if urlparse(self.browser_oidc_redirect_uri or "").fragment:
                raise ValueError("browser OIDC redirect URI cannot have a fragment")
        if self.browser_session_idle_seconds > self.browser_session_absolute_seconds:
            raise ValueError("browser session idle timeout cannot exceed the absolute timeout")
        if self.environment == "production" and self.browser_session_cookie_secure is False:
            raise ValueError("production browser session cookies must be Secure")
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
