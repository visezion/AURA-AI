from enum import StrEnum
from functools import lru_cache
from typing import Literal
from urllib.parse import urlparse

from pydantic import Field, SecretStr, model_validator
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
    # Exact single-label service names (for example "ollama") that may be used over plain HTTP as
    # provider hosts. They are treated as private hosts, so cloud_saas still rejects them.
    ai_internal_hosts: list[str] = Field(default_factory=list)
    # Base URL of a local runtime bundled with the deployment (for example the self-hosted
    # compose Ollama). When set, organizations without any AI provider get a "Local AI (Ollama)"
    # provider automatically (ADR-052). Ignored on cloud_saas and when the host is not allowed.
    ai_bundled_local_brain_url: str | None = None
    # Internal service names (for example "keycloak") over which the backend may call the JWKS and
    # token endpoints without TLS in production. The issuer and browser-facing URLs stay HTTPS.
    oidc_internal_hosts: list[str] = Field(default_factory=list)
    ai_allow_fake_connector: bool | None = None
    ai_credential_env_prefixes: list[str] = Field(default_factory=lambda: ["AURA_AI_KEY_"])
    ai_connect_timeout_seconds: float = Field(default=5.0, gt=0, le=60)
    ai_request_timeout_seconds: float = Field(default=120.0, gt=0, le=900)
    content_llm_review_enabled: bool = False
    ai_max_retries: int = Field(default=2, ge=0, le=5)
    ai_max_failover_providers: int = Field(default=3, ge=1, le=10)
    ai_circuit_failure_threshold: int = Field(default=5, ge=1, le=100)
    ai_circuit_open_seconds: int = Field(default=30, ge=1, le=3600)
    # Scheduled provider health probes (health endpoint only, never generation: zero cost).
    ai_health_probe_enabled: bool = True
    ai_health_probe_interval_seconds: int = Field(default=900, ge=60, le=86400)
    ai_health_probe_batch: int = Field(default=50, ge=1, le=500)
    ai_health_probe_concurrency: int = Field(default=4, ge=1, le=16)
    ai_health_history_days: int = Field(default=30, ge=1, le=365)
    ai_allowance_max_age_seconds: int = Field(default=3600, ge=60, le=604800)
    # --- durable jobs (ADR-005) ---
    celery_broker_url: str | None = None
    jobs_tenant_concurrency: int = Field(default=5, ge=1, le=100)
    jobs_default_max_attempts: int = Field(default=5, ge=1, le=20)
    jobs_retry_base_seconds: int = Field(default=15, ge=1, le=3600)
    jobs_retry_max_seconds: int = Field(default=900, ge=1, le=86400)
    jobs_slot_ttl_seconds: int = Field(default=900, ge=30, le=86400)
    jobs_sweep_interval_seconds: int = Field(default=60, ge=5, le=3600)
    jobs_stale_after_seconds: int = Field(default=120, ge=10, le=86400)
    # A running job whose heartbeat (jobs.updated_at, touched every jobs_heartbeat_seconds while
    # the handler runs) is older than this is treated as worker-lost by the sweeper.
    jobs_heartbeat_seconds: int = Field(default=30, ge=1, le=300)
    jobs_running_stale_seconds: int = Field(default=240, ge=30, le=86400)
    worker_metrics_port: int | None = Field(default=None, ge=1024, le=65535)
    # --- object storage (ADR-015/022) ---
    storage_backend: str = Field(default="local", pattern="^(local|s3)$")
    storage_local_root: str = "./var/objects"
    storage_max_object_bytes: int = Field(default=25 * 1024 * 1024, ge=1)
    storage_allowed_content_types: list[str] = Field(
        default_factory=lambda: [
            "image/png",
            "image/jpeg",
            "image/webp",
            "application/pdf",
            "text/plain",
            "text/csv",
            "application/json",
        ]
    )
    storage_presign_ttl_seconds: int = Field(default=300, ge=10, le=900)
    # Upload (PUT) URLs are short-lived: a presigned PUT cannot be revoked, so the window in
    # which stored bytes could be replaced must stay small. Downloads re-verify the checksum.
    storage_presign_put_ttl_seconds: int = Field(default=60, ge=10, le=300)
    # --- knowledge ingestion (docs/KNOWLEDGE.md) ---
    knowledge_fetch_max_bytes: int = Field(default=2 * 1024 * 1024, ge=1024, le=25 * 1024 * 1024)
    knowledge_fetch_timeout_seconds: float = Field(default=15.0, gt=0, le=120)
    knowledge_fetch_delay_seconds: float = Field(default=1.0, ge=0, le=30)
    knowledge_default_max_pages: int = Field(default=10, ge=1, le=50)
    knowledge_hard_max_pages: int = Field(default=50, ge=1, le=50)
    knowledge_text_max_chars: int = Field(default=200_000, ge=1000, le=2_000_000)
    knowledge_github_max_files: int = Field(default=30, ge=1, le=100)
    knowledge_embedding_batch_size: int = Field(default=16, ge=1, le=64)
    s3_endpoint_url: str | None = None
    s3_bucket: str | None = None
    s3_region: str = "us-east-1"
    s3_access_key_id: SecretStr | None = None
    s3_secret_access_key: SecretStr | None = None
    s3_addressing_style: str = Field(default="path", pattern="^(path|virtual|auto)$")
    malware_scanner: str = Field(default="disabled", pattern="^(disabled|clamav)$")
    clamav_host: str = "clamav"
    clamav_port: int = Field(default=3310, ge=1, le=65535)
    clamav_timeout_seconds: float = Field(default=30.0, gt=0, le=300)
    # --- consent-based email (docs/EMAIL.md) ---
    email_secret_key: SecretStr | None = None  # 32+ chars; derives SMTP-secret and hash keys
    public_base_url: str = "http://localhost:8000"  # absolute base for confirm/unsubscribe links
    email_send_batch_size: int = Field(default=25, ge=1, le=500)
    email_max_messages_per_run: int = Field(default=500, ge=1, le=10000)
    email_tenant_sends_per_minute: int = Field(default=120, ge=1, le=100000)
    email_max_message_attempts: int = Field(default=3, ge=1, le=10)
    email_token_ttl_hours: int = Field(default=48, ge=1, le=720)
    email_unsubscribe_token_ttl_days: int = Field(default=365, ge=1, le=3650)
    email_import_max_rows: int = Field(default=5000, ge=1, le=50000)
    rate_limit_public_per_minute: int = Field(default=30, ge=1)
    # --- private beta program (docs/BETA.md) ---
    # Optional platform sender for the beta double opt-in email. Unset: requests stay `unconfirmed`.
    platform_mail_host: str | None = None
    platform_mail_port: int = Field(default=587, ge=1, le=65535)
    platform_mail_security: str = Field(default="starttls", pattern="^(starttls|ssl|none)$")
    platform_mail_username: str | None = None
    platform_mail_password: SecretStr | None = None
    platform_mail_from: str | None = None
    beta_rate_ip_per_minute: int = Field(default=5, ge=1, le=600)
    feedback_max_per_user_per_hour: int = Field(default=20, ge=1, le=1000)
    # --- observability ---
    log_json: bool = True
    metrics_enabled: bool = False
    metrics_allowed_networks: list[str] = Field(default_factory=lambda: ["127.0.0.1/32", "::1/128"])
    metrics_bearer_token: SecretStr | None = None
    # --- rate limiting ---
    rate_limit_enabled: bool = True
    rate_limit_read_per_minute: int = Field(default=240, ge=1)
    rate_limit_write_per_minute: int = Field(default=60, ge=1)
    rate_limit_auth_per_minute: int = Field(default=20, ge=1)
    rate_limit_trust_forwarded_for: bool = False
    # --- first-party analytics (public collector) ---
    public_base_url: str | None = None
    max_request_body_bytes: int = Field(default=8 * 1024 * 1024, ge=1024)
    analytics_max_body_bytes: int = Field(default=4096, ge=256, le=65536)
    analytics_rate_ip_per_minute: int = Field(default=120, ge=1)
    analytics_rate_ip_site_per_minute: int = Field(default=60, ge=1)
    analytics_rate_site_per_minute: int = Field(default=6000, ge=1)
    analytics_link_rate_per_minute: int = Field(default=120, ge=1)
    # --- billing (ADR-021); active only for cloud_saas with billing_enabled ---
    billing_provider: str = Field(default="stripe", pattern="^(stripe|paddle)$")
    stripe_secret_key: SecretStr | None = None
    stripe_webhook_secret: SecretStr | None = None
    stripe_api_base: str = "https://api.stripe.com"
    paddle_api_key: SecretStr | None = None
    paddle_webhook_secret: SecretStr | None = None
    paddle_api_base: str = "https://api.paddle.com"
    billing_return_url: str | None = None
    billing_webhook_tolerance_seconds: int = Field(default=300, ge=30, le=3600)
    billing_grace_days: int = Field(default=7, ge=0, le=90)
    billing_http_timeout_seconds: float = Field(default=15.0, gt=0, le=120)
    trial_days: int = Field(default=0, ge=0, le=90)
    # --- platform administration (ADR-023); routes 404 unless enabled ---
    platform_admin_enabled: bool = False
    # --- secret store (ADR-014) and publishing ---
    secrets_master_keys: SecretStr | None = None
    secrets_active_key_id: str | None = None
    console_url: str = "http://localhost:5173"
    public_api_url: str = "http://localhost:8000"
    publishing_rate_per_connection_per_hour: int = Field(default=30, ge=1, le=1000)
    publishing_quiet_hours: str | None = Field(default=None, pattern=r"^\d{2}:\d{2}-\d{2}:\d{2}$")
    publishing_max_attempts: int = Field(default=6, ge=1, le=20)
    metrics_collection_days: int = Field(default=7, ge=1, le=30)
    # --- social engagement inbox (read-only sync through official provider APIs) ---
    social_sync_enabled: bool = True
    social_sync_interval_seconds: int = Field(default=300, ge=60, le=3600)
    social_sync_batch: int = Field(default=200, ge=1, le=1000)
    social_sync_per_tenant_batch: int = Field(default=10, ge=1, le=100)
    social_sync_max_pages: int = Field(default=3, ge=1, le=10)
    social_sync_min_interval_seconds: int = Field(default=30, ge=1, le=3600)
    # --- campaigns (autonomous cycle) ---
    campaign_cycle_interval_minutes: int = Field(default=60, ge=5, le=1440)
    campaign_max_drafts_per_cycle: int = Field(default=3, ge=1, le=20)
    campaign_sweep_batch: int = Field(default=100, ge=1, le=1000)
    # --- research (search port; default disabled = knowledge + manual competitors only) ---
    research_search_provider: Literal["none", "searxng"] = "none"
    research_searxng_url: str | None = Field(default=None, max_length=500)
    research_search_timeout_seconds: float = Field(default=10.0, gt=0, le=60)
    research_search_max_results: int = Field(default=8, ge=1, le=20)
    research_allow_private_search_host: bool | None = None
    # --- feature flag defaults (ADR-025); database rows override these ---
    feature_flag_defaults: dict[str, bool] = Field(default_factory=dict)
    cors_origins: list[str] = Field(
        default_factory=lambda: [
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://localhost:8080",
        ]
    )

    @property
    def billing_active(self) -> bool:
        return self.billing_enabled and self.deployment_model is DeploymentModel.CLOUD_SAAS

    @property
    def ai_private_hosts_allowed(self) -> bool:
        if self.ai_allow_private_provider_hosts is not None:
            return self.ai_allow_private_provider_hosts
        return self.deployment_model is not DeploymentModel.CLOUD_SAAS

    @property
    def research_private_search_allowed(self) -> bool:
        if self.research_allow_private_search_host is not None:
            return self.research_allow_private_search_host
        return self.deployment_model is not DeploymentModel.CLOUD_SAAS

    @property
    def ai_fake_connector_allowed(self) -> bool:
        if self.ai_allow_fake_connector is not None:
            return self.ai_allow_fake_connector
        return self.environment != "production"

    def _https_or_internal(self, url: str | None) -> bool:
        parsed = urlparse(url or "")
        if parsed.scheme == "https":
            return True
        internal = {host.strip().lower() for host in self.oidc_internal_hosts}
        return parsed.scheme == "http" and (parsed.hostname or "").lower() in internal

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
            if urlparse(self.oidc_issuer_url or "").scheme != "https":
                raise ValueError("production OIDC issuer URL must use HTTPS")
            if not self._https_or_internal(self.oidc_jwks_url):
                raise ValueError("production OIDC JWKS URL must use HTTPS")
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
            if self.environment == "production" and (
                any(
                    urlparse(value or "").scheme != "https"
                    for value in (
                        self.browser_oidc_authorize_url,
                        self.browser_oidc_redirect_uri,
                        self.browser_post_login_url,
                    )
                )
                or not self._https_or_internal(self.browser_oidc_token_url)
            ):
                raise ValueError("production browser OIDC URLs must use HTTPS")
            if urlparse(self.browser_oidc_redirect_uri or "").fragment:
                raise ValueError("browser OIDC redirect URI cannot have a fragment")
        if self.browser_session_idle_seconds > self.browser_session_absolute_seconds:
            raise ValueError("browser session idle timeout cannot exceed the absolute timeout")
        if self.environment == "production" and self.browser_session_cookie_secure is False:
            raise ValueError("production browser session cookies must be Secure")
        if self.storage_backend == "s3" and not (
            self.s3_bucket and self.s3_access_key_id and self.s3_secret_access_key
        ):
            raise ValueError("S3 storage requires bucket, access key id and secret access key")
        if self.billing_return_url and self.environment == "production":
            if urlparse(self.billing_return_url).scheme != "https":
                raise ValueError("production billing return URL must use HTTPS")
        if self.metrics_enabled and self.environment == "production":
            if not self.metrics_bearer_token and not self.metrics_allowed_networks:
                raise ValueError("production metrics require a bearer token or allowed networks")
        return self

    @property
    def broker_url(self) -> str:
        return self.celery_broker_url or self.valkey_url


@lru_cache
def get_settings() -> Settings:
    return Settings()
