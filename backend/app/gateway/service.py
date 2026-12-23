"""AI Gateway application service: provider admin, tenant policy, and metered generation.

Every mutation is authorized default-deny, idempotent and audited in the same transaction.
All SQL runs inside `tenant_transaction` (restricted role + transaction-local tenant context).
"""

import hashlib
import json
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal
from app.core.authorization import (
    ROLE_PERMISSIONS,
    AuthorizationDeniedError,
    Permission,
    authorize_membership,
)
from app.core.config import DeploymentModel, Settings
from app.core.entitlements import (
    EntitlementDeniedError,
    commit_reservation,
    reserve_quota,
)
from app.core.tenancy import tenant_transaction
from app.gateway.connectors.base import ProviderTarget
from app.gateway.contracts import (
    AuthMode,
    BillingMode,
    ConnectorManifest,
    DataClassification,
    ErrorKind,
    GatewayError,
    GatewayRequest,
    GatewayResult,
    Locality,
    ModelSpec,
    RouteExplanation,
    Usage,
)
from app.gateway.credentials import CredentialReferenceError, validate_credential_ref
from app.gateway.executor import GatewayRuntime, circuit_key, execute
from app.gateway.netpolicy import BaseUrlError, validate_base_url
from app.gateway.privacy import estimate_input_tokens
from app.gateway.resilience import CircuitState
from app.gateway.router import AgentPin, RouteCandidate, RoutingPolicy, route
from app.models import MembershipRole

AI_REQUEST_ENTITLEMENT = "ai.requests.monthly"
DEFAULT_POLICY_CLASSIFICATIONS = (DataClassification.PUBLIC, DataClassification.INTERNAL)
QUALITY_WINDOW_DAYS = 7
QUALITY_MIN_SAMPLES = 5


class GatewayServiceError(Exception):
    def __init__(self, code: str, *, status: int = 422, detail: str | None = None) -> None:
        self.code = code
        self.status = status
        self.detail = detail
        super().__init__(code)


# --------------------------------------------------------------------------- authorization


@dataclass(frozen=True)
class TenantAuthorization:
    user_id: UUID
    workspace_id: UUID
    role: MembershipRole


async def authorize_tenant_permission(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID, permission: Permission
) -> TenantAuthorization:
    """Tenant-level default-deny check: needs an active membership granting `permission`.

    Audit events require a workspace, so the authorizing membership's workspace is recorded.
    """
    async with tenant_transaction(session, tenant_id):
        resolved = (
            await session.execute(
                text("SELECT user_id, is_active FROM resolve_platform_user(:issuer, :subject)"),
                {"issuer": identity.issuer, "subject": identity.subject},
            )
        ).one_or_none()
        if resolved is None or not resolved.is_active:
            raise AuthorizationDeniedError
        rows = (
            await session.execute(
                text(
                    "SELECT workspace_id, role FROM memberships WHERE tenant_id = :tenant_id "
                    "AND user_id = :user_id AND status = 'active' ORDER BY created_at, id"
                ),
                {"tenant_id": tenant_id, "user_id": resolved.user_id},
            )
        ).all()
    for row in rows:
        role = MembershipRole(row.role)
        if permission in ROLE_PERMISSIONS[role]:
            return TenantAuthorization(resolved.user_id, row.workspace_id, role)
    raise AuthorizationDeniedError


async def _audit(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    workspace_id: UUID,
    actor: UUID,
    action: str,
    resource_type: str,
    resource_id: UUID,
    idempotency_key: str,
) -> None:
    await session.execute(
        text(
            "INSERT INTO audit_events (id, tenant_id, workspace_id, actor_user_id, action, "
            "resource_type, resource_id, idempotency_key) VALUES (:id, :tenant_id, "
            ":workspace_id, :actor, :action, :resource_type, :resource_id, :key)"
        ),
        {
            "id": uuid4(),
            "tenant_id": tenant_id,
            "workspace_id": workspace_id,
            "actor": actor,
            "action": action,
            "resource_type": resource_type,
            "resource_id": resource_id,
            "key": idempotency_key,
        },
    )


async def _audit_exists(
    session: AsyncSession, tenant_id: UUID, action: str, idempotency_key: str
) -> bool:
    return (
        await session.execute(
            text(
                "SELECT 1 FROM audit_events WHERE tenant_id = :tenant_id AND action = :action "
                "AND idempotency_key = :key"
            ),
            {"tenant_id": tenant_id, "action": action, "key": idempotency_key},
        )
    ).first() is not None


def _json(value: Any) -> Any:
    return json.loads(value) if isinstance(value, str) else value


# --------------------------------------------------------------------------- provider configs


class ProviderInput(BaseModel):
    model_config = ConfigDict(frozen=True)

    display_name: str = Field(min_length=1, max_length=120)
    base_url: str | None = Field(default=None, max_length=500)
    credential_ref: str | None = Field(default=None, max_length=120)
    billing_mode: BillingMode | None = None
    locality: Locality | None = None
    allowed_classifications: tuple[DataClassification, ...] | None = None
    models: tuple[ModelSpec, ...] = ()
    allowance_remaining: Decimal | None = Field(default=None, ge=0)
    enabled: bool = True


class ProviderView(BaseModel):
    id: UUID
    tenant_id: UUID
    connector_type: str
    display_name: str
    base_url: str | None
    credential_configured: bool
    billing_mode: BillingMode
    locality: Locality
    allowed_classifications: list[DataClassification]
    models: list[ModelSpec]
    allowance_remaining: Decimal | None
    allowance_verified_at: datetime | None
    enabled: bool
    version: int
    last_health_status: str | None
    last_health_at: datetime | None
    idempotent_replay: bool = False


_PROVIDER_COLUMNS = (
    "id, tenant_id, connector_type, display_name, base_url, credential_ref, billing_mode, "
    "locality, allowed_classifications, models, allowance_remaining, allowance_verified_at, "
    "enabled, version, last_health_status, last_health_at"
)


def _provider_view(row: Any, *, replay: bool = False) -> ProviderView:
    return ProviderView(
        id=row.id,
        tenant_id=row.tenant_id,
        connector_type=row.connector_type,
        display_name=row.display_name,
        base_url=row.base_url,
        credential_configured=bool(row.credential_ref),
        billing_mode=BillingMode(row.billing_mode),
        locality=Locality(row.locality),
        allowed_classifications=[DataClassification(c) for c in _json(row.allowed_classifications)],
        models=[ModelSpec.model_validate(m) for m in _json(row.models)],
        allowance_remaining=row.allowance_remaining,
        allowance_verified_at=row.allowance_verified_at,
        enabled=row.enabled,
        version=row.version,
        last_health_status=row.last_health_status,
        last_health_at=row.last_health_at,
        idempotent_replay=replay,
    )


@dataclass(frozen=True)
class _ValidatedProvider:
    base_url: str | None
    credential_ref: str | None
    billing_mode: BillingMode
    locality: Locality
    classifications: tuple[DataClassification, ...]
    models: tuple[ModelSpec, ...]
    allowance_remaining: Decimal | None


def tenant_credential_prefix(tenant_id: UUID) -> str:
    return f"AURA_AI_KEY_T{tenant_id.hex.upper()}_"


def _validate_provider(
    manifest: ConnectorManifest,
    payload: ProviderInput,
    settings: Settings,
    tenant_id: UUID | None = None,
) -> _ValidatedProvider:
    if manifest.connector_type == "fake" and not settings.ai_fake_connector_allowed:
        raise GatewayServiceError("connector_not_permitted")
    billing = payload.billing_mode or manifest.default_billing_mode
    if billing not in manifest.billing_modes_supported:
        raise GatewayServiceError("billing_mode_not_supported_by_connector")
    locality = payload.locality or manifest.default_locality
    if locality is not manifest.default_locality and not manifest.locality_configurable:
        raise GatewayServiceError("locality_not_configurable")
    base_url: str | None = None
    if payload.base_url:
        try:
            base_url = validate_base_url(
                payload.base_url,
                allow_private_hosts=settings.ai_private_hosts_allowed,
                production=settings.environment == "production",
                internal_hosts=settings.ai_internal_hosts,
            )
        except BaseUrlError as exc:
            raise GatewayServiceError("invalid_base_url", detail=str(exc)) from exc
    elif manifest.requires_base_url:
        raise GatewayServiceError("base_url_required")
    credential_ref = payload.credential_ref or None
    if credential_ref:
        if AuthMode.API_KEY not in manifest.auth_modes:
            raise GatewayServiceError("connector_does_not_use_credentials")
        try:
            name = validate_credential_ref(
                credential_ref, tuple(settings.ai_credential_env_prefixes)
            )
            if (
                settings.deployment_model is DeploymentModel.CLOUD_SAAS
                and tenant_id is not None
                and not name.startswith(tenant_credential_prefix(tenant_id))
            ):
                # Shared namespace keys belong to the platform: a tenant could otherwise point
                # one at its own base_url and receive it as a bearer token.
                raise CredentialReferenceError(
                    "credential_ref variable is not in this organization's namespace"
                )
        except CredentialReferenceError as exc:
            raise GatewayServiceError("invalid_credential_ref", detail=str(exc)) from exc
    elif manifest.requires_credential:
        raise GatewayServiceError("credential_ref_required")
    classifications = payload.allowed_classifications
    if classifications is None:
        classifications = tuple(
            c
            for c in manifest.data_handling_classes
            if c is not DataClassification.RESTRICTED or locality is Locality.LOCAL
        )
    for classification in classifications:
        if classification not in manifest.data_handling_classes:
            raise GatewayServiceError("classification_not_supported_by_connector")
        if classification is DataClassification.RESTRICTED and locality is not Locality.LOCAL:
            raise GatewayServiceError("restricted_requires_local_provider")
    if payload.allowance_remaining is not None and billing is not BillingMode.PREPAID_ALLOWANCE:
        raise GatewayServiceError("allowance_requires_prepaid_billing")
    return _ValidatedProvider(
        base_url,
        credential_ref,
        billing,
        locality,
        tuple(dict.fromkeys(classifications)),
        payload.models,
        payload.allowance_remaining,
    )


def _provider_params(v: _ValidatedProvider, payload: ProviderInput) -> dict[str, Any]:
    return {
        "display_name": payload.display_name,
        "base_url": v.base_url,
        "credential_ref": v.credential_ref,
        "billing_mode": v.billing_mode.value,
        "locality": v.locality.value,
        "classifications": json.dumps([c.value for c in v.classifications]),
        "models": json.dumps([m.model_dump(mode="json") for m in v.models]),
        "allowance_remaining": v.allowance_remaining,
        "allowance_verified_at": datetime.now(UTC) if v.allowance_remaining is not None else None,
        "enabled": payload.enabled,
    }


async def create_provider(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    connector_type: str,
    manifest: ConnectorManifest | None,
    payload: ProviderInput,
    idempotency_key: str,
    settings: Settings,
) -> ProviderView:
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    if manifest is None:
        raise GatewayServiceError("unknown_connector_type")
    validated = _validate_provider(manifest, payload, settings, tenant_id)
    params = _provider_params(validated, payload)
    provider_id = uuid4()
    try:
        async with tenant_transaction(session, tenant_id):
            existing = (
                await session.execute(
                    text(
                        f"SELECT {_PROVIDER_COLUMNS} FROM ai_provider_configs "
                        "WHERE tenant_id = :tenant_id AND idempotency_key = :key"
                    ),
                    {"tenant_id": tenant_id, "key": idempotency_key},
                )
            ).one_or_none()
            if existing is not None:
                view = _provider_view(existing, replay=True)
                if (view.connector_type, view.display_name) != (
                    connector_type,
                    payload.display_name,
                ):
                    raise GatewayServiceError("idempotency_conflict", status=409)
                return view
            row = (
                await session.execute(
                    text(
                        "INSERT INTO ai_provider_configs (id, tenant_id, connector_type, "
                        "display_name, base_url, credential_ref, billing_mode, locality, "
                        "allowed_classifications, models, allowance_remaining, "
                        "allowance_verified_at, enabled, version, idempotency_key) VALUES "
                        "(:id, :tenant_id, :connector_type, :display_name, :base_url, "
                        ":credential_ref, :billing_mode, :locality, "
                        "CAST(:classifications AS jsonb), CAST(:models AS jsonb), "
                        ":allowance_remaining, :allowance_verified_at, :enabled, 1, :key) "
                        f"RETURNING {_PROVIDER_COLUMNS}"
                    ),
                    {
                        **params,
                        "id": provider_id,
                        "tenant_id": tenant_id,
                        "connector_type": connector_type,
                        "key": idempotency_key,
                    },
                )
            ).one()
            await _audit(
                session,
                tenant_id=tenant_id,
                workspace_id=auth.workspace_id,
                actor=auth.user_id,
                action="ai_provider.created",
                resource_type="ai_provider_config",
                resource_id=provider_id,
                idempotency_key=idempotency_key,
            )
            return _provider_view(row)
    except IntegrityError as exc:
        raise GatewayServiceError("provider_name_conflict", status=409) from exc


async def list_providers(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> list[ProviderView]:
    await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    async with tenant_transaction(session, tenant_id):
        rows = (
            await session.execute(
                text(
                    f"SELECT {_PROVIDER_COLUMNS} FROM ai_provider_configs "
                    "WHERE tenant_id = :tenant_id ORDER BY display_name, id"
                ),
                {"tenant_id": tenant_id},
            )
        ).all()
    return [_provider_view(row) for row in rows]


async def _load_provider(session: AsyncSession, tenant_id: UUID, provider_id: UUID) -> Any:
    row = (
        await session.execute(
            text(
                f"SELECT {_PROVIDER_COLUMNS} FROM ai_provider_configs "
                "WHERE tenant_id = :tenant_id AND id = :id"
            ),
            {"tenant_id": tenant_id, "id": provider_id},
        )
    ).one_or_none()
    if row is None:
        raise GatewayServiceError("provider_not_found", status=404)
    return row


async def get_provider(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID, provider_id: UUID
) -> ProviderView:
    await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    async with tenant_transaction(session, tenant_id):
        return _provider_view(await _load_provider(session, tenant_id, provider_id))


async def update_provider(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    provider_id: UUID,
    manifest_lookup: Any,
    payload: ProviderInput,
    expected_version: int,
    idempotency_key: str,
    settings: Settings,
) -> ProviderView:
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    action = "ai_provider.updated"
    async with tenant_transaction(session, tenant_id):
        current = await _load_provider(session, tenant_id, provider_id)
        if await _audit_exists(session, tenant_id, action, idempotency_key):
            return _provider_view(current, replay=True)
    manifest = manifest_lookup(current.connector_type)
    if manifest is None:
        raise GatewayServiceError("unknown_connector_type")
    if payload.credential_ref is None and current.credential_ref:
        # The stored reference is never returned to clients; omitting it keeps it.
        payload = payload.model_copy(update={"credential_ref": current.credential_ref})
    validated = _validate_provider(manifest, payload, settings, tenant_id)
    try:
        async with tenant_transaction(session, tenant_id):
            row = (
                await session.execute(
                    text(
                        "UPDATE ai_provider_configs SET display_name = :display_name, "
                        "base_url = :base_url, credential_ref = :credential_ref, "
                        "billing_mode = :billing_mode, locality = :locality, "
                        "allowed_classifications = CAST(:classifications AS jsonb), "
                        "models = CAST(:models AS jsonb), "
                        "allowance_remaining = :allowance_remaining, "
                        "allowance_verified_at = :allowance_verified_at, enabled = :enabled, "
                        "version = version + 1, updated_at = now() "
                        "WHERE tenant_id = :tenant_id AND id = :id AND version = :expected "
                        f"RETURNING {_PROVIDER_COLUMNS}"
                    ),
                    {
                        **_provider_params(validated, payload),
                        "tenant_id": tenant_id,
                        "id": provider_id,
                        "expected": expected_version,
                    },
                )
            ).one_or_none()
            if row is None:
                raise GatewayServiceError("version_conflict", status=409)
            await _audit(
                session,
                tenant_id=tenant_id,
                workspace_id=auth.workspace_id,
                actor=auth.user_id,
                action=action,
                resource_type="ai_provider_config",
                resource_id=provider_id,
                idempotency_key=idempotency_key,
            )
            return _provider_view(row)
    except IntegrityError as exc:
        raise GatewayServiceError("provider_name_conflict", status=409) from exc


async def delete_provider(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    provider_id: UUID,
    idempotency_key: str,
) -> None:
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    action = "ai_provider.deleted"
    async with tenant_transaction(session, tenant_id):
        if await _audit_exists(session, tenant_id, action, idempotency_key):
            return
        deleted = (
            await session.execute(
                text("DELETE FROM ai_provider_configs WHERE tenant_id = :t AND id = :id"),
                {"t": tenant_id, "id": provider_id},
            )
        ).rowcount
        if not deleted:
            raise GatewayServiceError("provider_not_found", status=404)
        await _audit(
            session,
            tenant_id=tenant_id,
            workspace_id=auth.workspace_id,
            actor=auth.user_id,
            action=action,
            resource_type="ai_provider_config",
            resource_id=provider_id,
            idempotency_key=idempotency_key,
        )


def target_from_row(row: Any) -> ProviderTarget:
    return ProviderTarget(
        id=row.id,
        connector_type=row.connector_type,
        base_url=row.base_url,
        credential_ref=row.credential_ref,
        billing_mode=BillingMode(row.billing_mode),
        locality=Locality(row.locality),
    )


class HealthView(BaseModel):
    provider_id: UUID
    healthy: bool
    latency_ms: int
    detail: str
    models_discovered: int
    idempotent_replay: bool = False


async def check_provider_health(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    provider_id: UUID,
    idempotency_key: str,
    runtime: GatewayRuntime,
) -> HealthView:
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    action = "ai_provider.health_checked"
    async with tenant_transaction(session, tenant_id):
        row = await _load_provider(session, tenant_id, provider_id)
        replay = await _audit_exists(session, tenant_id, action, idempotency_key)
    if replay:
        return HealthView(
            provider_id=provider_id,
            healthy=row.last_health_status == "healthy",
            latency_ms=0,
            detail="idempotent_replay",
            models_discovered=len(_json(row.models)),
            idempotent_replay=True,
        )
    connector = runtime.registry.get(row.connector_type)
    # No database transaction is held across the network probe.
    report = await connector.health(target_from_row(row))
    key = circuit_key(tenant_id, provider_id)
    models = _json(row.models)
    if report.healthy:
        await runtime.breaker.record_success(key)
        if connector.manifest.supports_model_discovery and report.models:
            existing = {m["id"]: m for m in models}
            models = [existing.get(m.id, m.model_dump(mode="json")) for m in report.models]
    async with tenant_transaction(session, tenant_id):
        await session.execute(
            text(
                "UPDATE ai_provider_configs SET last_health_status = :status, "
                "last_health_at = now(), models = CAST(:models AS jsonb), "
                "version = version + 1, updated_at = now() "
                "WHERE tenant_id = :tenant_id AND id = :id"
            ),
            {
                "status": "healthy" if report.healthy else "unhealthy",
                "models": json.dumps(models),
                "tenant_id": tenant_id,
                "id": provider_id,
            },
        )
        await _audit(
            session,
            tenant_id=tenant_id,
            workspace_id=auth.workspace_id,
            actor=auth.user_id,
            action=action,
            resource_type="ai_provider_config",
            resource_id=provider_id,
            idempotency_key=idempotency_key,
        )
    return HealthView(
        provider_id=provider_id,
        healthy=report.healthy,
        latency_ms=report.latency_ms,
        detail=report.detail,
        models_discovered=len(models),
    )


# --------------------------------------------------------------------------- tenant policy


class AIPolicyView(BaseModel):
    tenant_id: UUID
    zero_cost_mode: bool = True
    allowed_classifications: list[DataClassification]
    redact_emails: bool = False
    version: int = 0
    idempotent_replay: bool = False


def _default_policy(tenant_id: UUID) -> AIPolicyView:
    return AIPolicyView(
        tenant_id=tenant_id, allowed_classifications=list(DEFAULT_POLICY_CLASSIFICATIONS)
    )


def _policy_view(row: Any, *, replay: bool = False) -> AIPolicyView:
    return AIPolicyView(
        tenant_id=row.tenant_id,
        zero_cost_mode=row.zero_cost_mode,
        allowed_classifications=[DataClassification(c) for c in _json(row.allowed_classifications)],
        redact_emails=row.redact_emails,
        version=row.version,
        idempotent_replay=replay,
    )


async def _read_policy(session: AsyncSession, tenant_id: UUID) -> AIPolicyView:
    row = (
        await session.execute(
            text(
                "SELECT tenant_id, zero_cost_mode, allowed_classifications, redact_emails, "
                "version FROM ai_policy WHERE tenant_id = :tenant_id"
            ),
            {"tenant_id": tenant_id},
        )
    ).one_or_none()
    return _default_policy(tenant_id) if row is None else _policy_view(row)


async def get_policy(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> AIPolicyView:
    await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    async with tenant_transaction(session, tenant_id):
        return await _read_policy(session, tenant_id)


async def put_policy(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    *,
    zero_cost_mode: bool,
    allowed_classifications: tuple[DataClassification, ...],
    redact_emails: bool,
    expected_version: int,
    idempotency_key: str,
) -> AIPolicyView:
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    action = "ai_policy.updated"
    params = {
        "tenant_id": tenant_id,
        "zero": zero_cost_mode,
        "classes": json.dumps([c.value for c in dict.fromkeys(allowed_classifications)]),
        "emails": redact_emails,
        "expected": expected_version,
    }
    async with tenant_transaction(session, tenant_id):
        if await _audit_exists(session, tenant_id, action, idempotency_key):
            replay = await _read_policy(session, tenant_id)
            return replay.model_copy(update={"idempotent_replay": True})
        current = await _read_policy(session, tenant_id)
        if current.version != expected_version:
            raise GatewayServiceError("version_conflict", status=409)
        if current.version == 0:
            statement = (
                "INSERT INTO ai_policy (tenant_id, zero_cost_mode, allowed_classifications, "
                "redact_emails, version) VALUES (:tenant_id, :zero, CAST(:classes AS jsonb), "
                ":emails, 1) RETURNING tenant_id, zero_cost_mode, allowed_classifications, "
                "redact_emails, version"
            )
        else:
            statement = (
                "UPDATE ai_policy SET zero_cost_mode = :zero, "
                "allowed_classifications = CAST(:classes AS jsonb), redact_emails = :emails, "
                "version = version + 1, updated_at = now() WHERE tenant_id = :tenant_id "
                "AND version = :expected RETURNING tenant_id, zero_cost_mode, "
                "allowed_classifications, redact_emails, version"
            )
        row = (await session.execute(text(statement), params)).one_or_none()
        if row is None:
            raise GatewayServiceError("version_conflict", status=409)
        await _audit(
            session,
            tenant_id=tenant_id,
            workspace_id=auth.workspace_id,
            actor=auth.user_id,
            action=action,
            resource_type="ai_policy",
            resource_id=tenant_id,
            idempotency_key=idempotency_key,
        )
        return _policy_view(row)


# --------------------------------------------------------------------------- agent routes


class AgentRouteView(BaseModel):
    agent_key: str
    provider_config_id: UUID
    model: str | None
    version: int


async def list_agent_routes(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> list[AgentRouteView]:
    await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    async with tenant_transaction(session, tenant_id):
        rows = (
            await session.execute(
                text(
                    "SELECT agent_key, provider_config_id, model, version FROM ai_agent_routes "
                    "WHERE tenant_id = :t ORDER BY agent_key"
                ),
                {"t": tenant_id},
            )
        ).all()
    return [AgentRouteView(**row._mapping) for row in rows]


async def put_agent_route(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    agent_key: str,
    provider_config_id: UUID,
    model: str | None,
    idempotency_key: str,
) -> AgentRouteView:
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    action = "ai_agent_route.pinned"
    try:
        async with tenant_transaction(session, tenant_id):
            if await _audit_exists(session, tenant_id, action, idempotency_key):
                row = (
                    await session.execute(
                        text(
                            "SELECT agent_key, provider_config_id, model, version "
                            "FROM ai_agent_routes WHERE tenant_id = :t AND agent_key = :a"
                        ),
                        {"t": tenant_id, "a": agent_key},
                    )
                ).one_or_none()
                if row is not None:
                    return AgentRouteView(**row._mapping)
            row = (
                await session.execute(
                    text(
                        "INSERT INTO ai_agent_routes (id, tenant_id, agent_key, "
                        "provider_config_id, model, version) VALUES (:id, :t, :a, :p, :m, 1) "
                        "ON CONFLICT (tenant_id, agent_key) DO UPDATE SET "
                        "provider_config_id = EXCLUDED.provider_config_id, "
                        "model = EXCLUDED.model, version = ai_agent_routes.version + 1, "
                        "updated_at = now() RETURNING id, agent_key, provider_config_id, "
                        "model, version"
                    ),
                    {
                        "id": uuid4(),
                        "t": tenant_id,
                        "a": agent_key,
                        "p": provider_config_id,
                        "m": model,
                    },
                )
            ).one()
            await _audit(
                session,
                tenant_id=tenant_id,
                workspace_id=auth.workspace_id,
                actor=auth.user_id,
                action=action,
                resource_type="ai_agent_route",
                resource_id=row.id,
                idempotency_key=idempotency_key,
            )
            return AgentRouteView(
                agent_key=row.agent_key,
                provider_config_id=row.provider_config_id,
                model=row.model,
                version=row.version,
            )
    except IntegrityError as exc:
        raise GatewayServiceError("provider_not_found", status=404) from exc


# --------------------------------------------------------------------------- generation


def _hash(*parts: str) -> str:
    return hashlib.sha256(":".join(parts).encode()).hexdigest()


def _candidates_from_rows(
    rows: list[Any],
    runtime: GatewayRuntime,
    stats: dict[tuple[UUID, str], tuple[float | None, float | None]],
    circuits: dict[UUID, CircuitState],
) -> tuple[list[RouteCandidate], dict[UUID, ProviderTarget]]:
    candidates: list[RouteCandidate] = []
    targets: dict[UUID, ProviderTarget] = {}
    for row in rows:
        if row.connector_type not in runtime.registry:
            continue
        manifest = runtime.registry.get(row.connector_type).manifest
        try:
            models = [ModelSpec.model_validate(m) for m in _json(row.models)]
            classes = frozenset(DataClassification(c) for c in _json(row.allowed_classifications))
        except (ValidationError, ValueError):
            continue  # unreadable config fails closed: provider is not a candidate
        models = models or list(manifest.models)
        targets[row.id] = target_from_row(row)
        for model in models:
            quality, latency = stats.get((row.id, model.id), (None, None))
            candidates.append(
                RouteCandidate(
                    provider_config_id=row.id,
                    connector_type=row.connector_type,
                    billing_mode=BillingMode(row.billing_mode),
                    locality=Locality(row.locality),
                    provider_classifications=classes,
                    connector_classifications=frozenset(manifest.data_handling_classes),
                    model=model,
                    circuit=circuits.get(row.id, CircuitState.CLOSED),
                    allowance_remaining=row.allowance_remaining,
                    allowance_verified_at=row.allowance_verified_at,
                    quality=quality,
                    avg_latency_ms=latency,
                )
            )
    return candidates, targets


async def _finalize(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    workspace_id: UUID,
    actor: UUID,
    ledger_id: UUID,
    idempotency_key: str,
    outcome: str,
    error_kind: ErrorKind | None,
    explanation: RouteExplanation,
    result: GatewayResult | None,
) -> None:
    async with tenant_transaction(session, tenant_id, workspace_id):
        await session.execute(
            text(
                "UPDATE ai_requests SET outcome = :outcome, error_kind = :error_kind, "
                "provider_config_id = :provider, connector_type = :connector, model = :model, "
                "input_tokens = :input_tokens, output_tokens = :output_tokens, "
                "cost_estimate_usd = :cost, cost_certain = :certain, latency_ms = :latency, "
                "response_hash = :response_hash, route_explanation = CAST(:route AS jsonb), "
                "updated_at = now() WHERE id = :id AND tenant_id = :tenant_id"
            ),
            {
                "outcome": outcome,
                "error_kind": error_kind.value if error_kind else None,
                "provider": result.provider_config_id if result else None,
                "connector": result.connector_type if result else None,
                "model": result.model if result else None,
                "input_tokens": result.usage.input_tokens if result else 0,
                "output_tokens": result.usage.output_tokens if result else 0,
                "cost": result.cost_estimate_usd if result else None,
                "certain": result.cost_certain if result else False,
                "latency": result.latency_ms if result else None,
                "response_hash": _hash(str(tenant_id), result.text or "") if result else None,
                "route": json.dumps(explanation.model_dump(mode="json")),
                "id": ledger_id,
                "tenant_id": tenant_id,
            },
        )
        await _audit(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor=actor,
            action=f"ai.request.{outcome}",
            resource_type="ai_request",
            resource_id=ledger_id,
            idempotency_key=idempotency_key,
        )


async def _release_reservation(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, reservation_id: UUID
) -> None:
    async with tenant_transaction(session, tenant_id, workspace_id):
        await session.execute(
            text(
                "UPDATE quota_reservations SET status = 'released' "
                "WHERE id = :id AND tenant_id = :tenant_id AND status = 'active'"
            ),
            {"id": reservation_id, "tenant_id": tenant_id},
        )


async def generate(
    session: AsyncSession,
    identity: IdentityPrincipal,
    request: GatewayRequest,
    runtime: GatewayRuntime,
    settings: Settings,
) -> GatewayResult:
    """Authorize, claim the idempotency key, route, meter, call, record, and audit."""
    tenant_id, workspace_id = request.tenant_id, request.workspace_id
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    request_hash = _hash(request.model_dump_json(exclude={"idempotency_key"}))
    prompt_hash = _hash(str(tenant_id), json.dumps([m.model_dump() for m in request.messages]))
    ledger_id = uuid4()

    async with tenant_transaction(session, tenant_id, workspace_id):
        claimed = (
            await session.execute(
                text(
                    "INSERT INTO ai_requests (id, tenant_id, workspace_id, actor_user_id, "
                    "idempotency_key, request_hash, prompt_hash, agent_key, task_class, "
                    "data_classification, outcome) VALUES (:id, :tenant_id, :workspace_id, "
                    ":actor, :key, :request_hash, :prompt_hash, :agent, :task, :classification, "
                    "'pending') ON CONFLICT (tenant_id, idempotency_key) DO NOTHING "
                    "RETURNING id"
                ),
                {
                    "id": ledger_id,
                    "tenant_id": tenant_id,
                    "workspace_id": workspace_id,
                    "actor": auth.user_id,
                    "key": request.idempotency_key,
                    "request_hash": request_hash,
                    "prompt_hash": prompt_hash,
                    "agent": request.agent_key,
                    "task": request.task_class,
                    "classification": request.data_classification.value,
                },
            )
        ).one_or_none()
        existing = None
        if claimed is None:
            existing = (
                await session.execute(
                    text(
                        "SELECT id, workspace_id, request_hash, outcome, error_kind, "
                        "provider_config_id, connector_type, model, input_tokens, output_tokens, "
                        "cost_estimate_usd, cost_certain, latency_ms, route_explanation "
                        "FROM ai_requests WHERE tenant_id = :t AND idempotency_key = :key"
                    ),
                    {"t": tenant_id, "key": request.idempotency_key},
                )
            ).one()
    if existing is not None:
        return _replay(existing, workspace_id, request_hash, request)

    # ---- route (reads only)
    async with tenant_transaction(session, tenant_id, workspace_id):
        policy = await _read_policy(session, tenant_id)
        rows = (
            await session.execute(
                text(
                    f"SELECT {_PROVIDER_COLUMNS} FROM ai_provider_configs "
                    "WHERE tenant_id = :t AND enabled ORDER BY id"
                ),
                {"t": tenant_id},
            )
        ).all()
        pin_row = (
            await session.execute(
                text(
                    "SELECT provider_config_id, model FROM ai_agent_routes "
                    "WHERE tenant_id = :t AND agent_key = :a"
                ),
                {"t": tenant_id, "a": request.agent_key},
            )
        ).one_or_none()
        stat_rows = (
            await session.execute(
                text(
                    "SELECT provider_config_id, model, count(*) AS total, "
                    "count(*) FILTER (WHERE outcome = 'succeeded') AS ok, "
                    "avg(latency_ms) FILTER (WHERE outcome = 'succeeded') AS latency "
                    "FROM ai_requests WHERE tenant_id = :t AND provider_config_id IS NOT NULL "
                    "AND created_at > now() - make_interval(days => :days) "
                    "GROUP BY provider_config_id, model"
                ),
                {"t": tenant_id, "days": QUALITY_WINDOW_DAYS},
            )
        ).all()
    stats = {
        (s.provider_config_id, s.model): (
            s.ok / s.total if s.total >= QUALITY_MIN_SAMPLES else None,
            float(s.latency) if s.latency is not None else None,
        )
        for s in stat_rows
    }
    circuits = {row.id: await runtime.breaker.state(circuit_key(tenant_id, row.id)) for row in rows}
    candidates, targets = _candidates_from_rows(rows, runtime, stats, circuits)
    decision = route(
        request,
        RoutingPolicy(
            zero_cost_mode=policy.zero_cost_mode,
            allowed_classifications=frozenset(policy.allowed_classifications),
            allowance_max_age=timedelta(seconds=settings.ai_allowance_max_age_seconds),
        ),
        candidates,
        input_tokens=estimate_input_tokens(request),
        now=datetime.now(UTC),
        pin=AgentPin(pin_row.provider_config_id, pin_row.model) if pin_row else None,
    )

    async def finish_blocked(kind: ErrorKind, outcome: str = "blocked") -> None:
        await _finalize(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor=auth.user_id,
            ledger_id=ledger_id,
            idempotency_key=request.idempotency_key,
            outcome=outcome,
            error_kind=kind,
            explanation=decision.explanation,
            result=None,
        )

    if not decision.ranked:
        await finish_blocked(ErrorKind.POLICY_BLOCKED)
        raise decision.blocked_error()

    # ---- meter: reserve before the call, commit after success
    try:
        reservation = await reserve_quota(
            session,
            tenant_id,
            workspace_id,
            AI_REQUEST_ENTITLEMENT,
            1,
            f"ai:request:{request.idempotency_key}",
        )
    except EntitlementDeniedError as exc:
        await finish_blocked(ErrorKind.QUOTA)
        raise GatewayError(ErrorKind.QUOTA, exc.code, explanation=decision.explanation) from exc

    try:
        result = await execute(
            request,
            decision,
            targets,
            runtime,
            request_id=ledger_id,
            redact_emails=policy.redact_emails,
        )
    except GatewayError as error:
        await _finalize(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor=auth.user_id,
            ledger_id=ledger_id,
            idempotency_key=request.idempotency_key,
            outcome="failed",
            error_kind=error.kind,
            explanation=decision.explanation,
            result=None,
        )
        await _release_reservation(session, tenant_id, workspace_id, reservation.reservation_id)
        raise
    except Exception:
        await _finalize(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor=auth.user_id,
            ledger_id=ledger_id,
            idempotency_key=request.idempotency_key,
            outcome="failed",
            error_kind=ErrorKind.UNAVAILABLE,
            explanation=decision.explanation,
            result=None,
        )
        await _release_reservation(session, tenant_id, workspace_id, reservation.reservation_id)
        raise

    await _finalize(
        session,
        tenant_id=tenant_id,
        workspace_id=workspace_id,
        actor=auth.user_id,
        ledger_id=ledger_id,
        idempotency_key=request.idempotency_key,
        outcome="succeeded",
        error_kind=None,
        explanation=result.route,
        result=result,
    )
    await commit_reservation(session, tenant_id, workspace_id, reservation.reservation_id)
    return result


def _replay(
    row: Any, workspace_id: UUID, request_hash: str, request: GatewayRequest
) -> GatewayResult:
    if row.workspace_id != workspace_id or row.request_hash != request_hash:
        raise GatewayServiceError("idempotency_conflict", status=409)
    if row.outcome == "pending":
        raise GatewayServiceError("request_in_progress", status=409)
    explanation = RouteExplanation.model_validate(_json(row.route_explanation))
    if row.outcome != "succeeded":
        kind = ErrorKind(row.error_kind) if row.error_kind else ErrorKind.UNAVAILABLE
        raise GatewayError(kind, "idempotent_replay_of_failed_request", explanation=explanation)
    # Only metadata is persisted, so a replay returns evidence without the generated text.
    return GatewayResult(
        request_id=row.id,
        idempotent_replay=True,
        provider_config_id=row.provider_config_id,
        connector_type=row.connector_type,
        model=row.model,
        usage=Usage(input_tokens=row.input_tokens, output_tokens=row.output_tokens),
        cost_estimate_usd=row.cost_estimate_usd,
        cost_certain=row.cost_certain,
        latency_ms=row.latency_ms,
        route=explanation,
    )
