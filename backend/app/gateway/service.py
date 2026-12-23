"""AI Gateway application service: provider admin, tenant policy, and metered generation.

Every mutation is authorized default-deny, idempotent and audited in the same transaction.
All SQL runs inside `tenant_transaction` (restricted role + transaction-local tenant context).
"""

import hashlib
import json
import logging
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError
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
from app.core.config import DeploymentModel, Settings, get_settings
from app.core.entitlements import (
    EntitlementDeniedError,
    commit_reservation,
    reserve_quota,
)
from app.core.secrets import SecretStore, SecretStoreError
from app.core.tenancy import tenant_transaction
from app.gateway.catalog import get_preset, preset_model_for, validate_settings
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
from app.gateway.credentials import (
    AI_KEY_PURPOSE,
    CredentialReferenceError,
    credential_scope,
    is_secret_ref,
    make_secret_ref,
    parse_secret_ref,
    validate_credential_ref,
)
from app.gateway.executor import GatewayRuntime, circuit_key, execute
from app.gateway.health_history import record_health_check
from app.gateway.netpolicy import BaseUrlError, validate_base_url
from app.gateway.privacy import estimate_input_tokens
from app.gateway.resilience import CircuitState
from app.gateway.router import AgentPin, RouteCandidate, RoutingPolicy, route
from app.models import MembershipRole

AI_REQUEST_ENTITLEMENT = "ai.requests.monthly"
DEFAULT_POLICY_CLASSIFICATIONS = (DataClassification.PUBLIC, DataClassification.INTERNAL)
QUALITY_WINDOW_DAYS = 7
QUALITY_MIN_SAMPLES = 5
MAX_FALLBACKS = 3
MIN_API_KEY_CHARS = 8
MAX_API_KEY_CHARS = 4096

logger = logging.getLogger("aura.gateway")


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


class ProviderFields(BaseModel):
    """Provider configuration shared by create and update (no key material)."""

    model_config = ConfigDict(frozen=True)

    display_name: str = Field(min_length=1, max_length=120)
    base_url: str | None = Field(default=None, max_length=500)
    credential_ref: str | None = Field(default=None, max_length=120)
    preset_key: str | None = Field(default=None, max_length=40)
    settings: dict[str, str] = Field(default_factory=dict, max_length=12)
    billing_mode: BillingMode | None = None
    locality: Locality | None = None
    allowed_classifications: tuple[DataClassification, ...] | None = None
    models: tuple[ModelSpec, ...] = ()
    allowance_remaining: Decimal | None = Field(default=None, ge=0)
    enabled: bool = True


class ProviderInput(ProviderFields):
    # Write-only: accepted on create, stored encrypted, never returned, logged or audited.
    # Size is checked in the service (not by a pydantic constraint) so a validation error can
    # never echo the key back.
    api_key: SecretStr | None = Field(default=None, repr=False)


class ProviderView(BaseModel):
    id: UUID
    tenant_id: UUID
    connector_type: str
    display_name: str
    base_url: str | None
    credential_configured: bool
    credential_kind: str = "none"
    preset_key: str | None = None
    settings: dict[str, str] = Field(default_factory=dict)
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
    "enabled, version, last_health_status, last_health_at, settings, preset_key"
)


def _credential_kind(ref: str | None) -> str:
    if not ref:
        return "none"
    return "secret" if is_secret_ref(ref) else "env"


def _provider_view(row: Any, *, replay: bool = False) -> ProviderView:
    return ProviderView(
        id=row.id,
        tenant_id=row.tenant_id,
        connector_type=row.connector_type,
        display_name=row.display_name,
        base_url=row.base_url,
        credential_configured=bool(row.credential_ref),
        credential_kind=_credential_kind(row.credential_ref),
        preset_key=row.preset_key,
        settings={str(k): str(v) for k, v in _json(row.settings).items()},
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
    settings: dict[str, str]
    preset_key: str | None
    api_key: str | None


def tenant_credential_prefix(tenant_id: UUID) -> str:
    return f"AURA_AI_KEY_T{tenant_id.hex.upper()}_"


def _validate_provider(
    manifest: ConnectorManifest,
    payload: ProviderInput,
    settings: Settings,
    tenant_id: UUID | None = None,
    *,
    current_ref: str | None = None,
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
    api_key = payload.api_key.get_secret_value().strip() if payload.api_key else None
    if api_key is not None:
        if AuthMode.API_KEY not in manifest.auth_modes:
            raise GatewayServiceError("connector_does_not_use_credentials")
        if credential_ref and credential_ref != current_ref:
            raise GatewayServiceError("api_key_and_credential_ref_conflict")
        if (
            not MIN_API_KEY_CHARS <= len(api_key) <= MAX_API_KEY_CHARS
            or not api_key.isprintable()
            or any(c.isspace() for c in api_key)
        ):
            raise GatewayServiceError("api_key_invalid")
        credential_ref = None  # replaced by the stored secret reference
    elif credential_ref and is_secret_ref(credential_ref):
        # A stored-secret reference can only be kept, never supplied: it would otherwise let a
        # client name any secret id. Resolution is additionally tenant-scoped (defense in depth).
        if credential_ref != current_ref:
            raise GatewayServiceError("invalid_credential_ref")
    elif credential_ref:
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
    if not credential_ref and api_key is None and manifest.requires_credential:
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
    try:
        provider_settings = validate_settings(payload.settings)
    except ValueError as exc:
        raise GatewayServiceError("invalid_provider_settings", detail=str(exc)) from exc
    if provider_settings.get("url_style") == "azure_deployments" and (
        "api_version" not in provider_settings
    ):
        raise GatewayServiceError("azure_api_version_required")
    if payload.preset_key is not None:
        preset = get_preset(payload.preset_key)
        if preset is None or preset.connector_type != manifest.connector_type:
            raise GatewayServiceError("unknown_preset")
    return _ValidatedProvider(
        base_url,
        credential_ref,
        billing,
        locality,
        tuple(dict.fromkeys(classifications)),
        payload.models,
        payload.allowance_remaining,
        provider_settings,
        payload.preset_key,
        api_key,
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
        "settings": json.dumps(v.settings),
        "preset_key": v.preset_key,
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
    store: SecretStore | None = None,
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
            if validated.api_key is not None:
                # Same transaction as the provider row: both commit or neither does.
                secret_id = await _secret_store(store).put_secret(
                    session, tenant_id, auth.workspace_id, AI_KEY_PURPOSE, validated.api_key
                )
                params["credential_ref"] = make_secret_ref(secret_id)
            row = (
                await session.execute(
                    text(
                        "INSERT INTO ai_provider_configs (id, tenant_id, connector_type, "
                        "display_name, base_url, credential_ref, billing_mode, locality, "
                        "allowed_classifications, models, allowance_remaining, "
                        "allowance_verified_at, enabled, version, idempotency_key, settings, "
                        "preset_key) VALUES "
                        "(:id, :tenant_id, :connector_type, :display_name, :base_url, "
                        ":credential_ref, :billing_mode, :locality, "
                        "CAST(:classifications AS jsonb), CAST(:models AS jsonb), "
                        ":allowance_remaining, :allowance_verified_at, :enabled, 1, :key, "
                        "CAST(:settings AS jsonb), :preset_key) "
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
    except SecretStoreError as exc:
        raise GatewayServiceError("secret_store_unavailable", status=503) from exc


def _secret_store(store: SecretStore | None) -> SecretStore:
    return store if store is not None else SecretStore()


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
    store: SecretStore | None = None,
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
    validated = _validate_provider(
        manifest, payload, settings, tenant_id, current_ref=current.credential_ref
    )
    try:
        async with tenant_transaction(session, tenant_id):
            params = _provider_params(validated, payload)
            if validated.api_key is not None:
                params["credential_ref"] = await _store_provider_key(
                    session,
                    _secret_store(store),
                    tenant_id,
                    auth.workspace_id,
                    current.credential_ref,
                    validated.api_key,
                )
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
                        "settings = CAST(:settings AS jsonb), preset_key = :preset_key, "
                        "version = version + 1, updated_at = now() "
                        "WHERE tenant_id = :tenant_id AND id = :id AND version = :expected "
                        f"RETURNING {_PROVIDER_COLUMNS}"
                    ),
                    {
                        **params,
                        "tenant_id": tenant_id,
                        "id": provider_id,
                        "expected": expected_version,
                    },
                )
            ).one_or_none()
            if row is None:
                raise GatewayServiceError("version_conflict", status=409)
            await _drop_replaced_secret(
                session, _secret_store(store), tenant_id, current.credential_ref, row.credential_ref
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
            return _provider_view(row)
    except IntegrityError as exc:
        raise GatewayServiceError("provider_name_conflict", status=409) from exc
    except SecretStoreError as exc:
        raise GatewayServiceError("secret_store_unavailable", status=503) from exc


async def _store_provider_key(
    session: AsyncSession,
    store: SecretStore,
    tenant_id: UUID,
    workspace_id: UUID,
    current_ref: str | None,
    api_key: str,
) -> str:
    """Seal ``api_key``: re-seal in place when the provider already has a stored secret."""
    if current_ref and is_secret_ref(current_ref):
        try:
            secret_id = parse_secret_ref(current_ref)
            await store.put_secret(
                session, tenant_id, workspace_id, AI_KEY_PURPOSE, api_key, secret_id=secret_id
            )
            return current_ref
        except (CredentialReferenceError, SecretStoreError):
            pass  # dangling reference: fall through and store a fresh secret
    new_id = await store.put_secret(session, tenant_id, workspace_id, AI_KEY_PURPOSE, api_key)
    return make_secret_ref(new_id)


async def _drop_replaced_secret(
    session: AsyncSession,
    store: SecretStore,
    tenant_id: UUID,
    old_ref: str | None,
    new_ref: str | None,
) -> None:
    if old_ref and is_secret_ref(old_ref) and old_ref != new_ref:
        try:
            await store.delete_secret(session, tenant_id, parse_secret_ref(old_ref))
        except CredentialReferenceError:
            return


def _check_api_key(key: str) -> None:
    if (
        not MIN_API_KEY_CHARS <= len(key) <= MAX_API_KEY_CHARS
        or not key.isprintable()
        or any(c.isspace() for c in key)
    ):
        raise GatewayServiceError("api_key_invalid")


async def rotate_provider_key(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    provider_id: UUID,
    api_key: SecretStr,
    idempotency_key: str,
    store: SecretStore | None = None,
) -> ProviderView:
    """Replace the stored API key. The new key is sealed under the active master key."""
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    action = "ai_provider.key_rotated"
    key = api_key.get_secret_value().strip()
    _check_api_key(key)
    try:
        async with tenant_transaction(session, tenant_id):
            current = await _load_provider(session, tenant_id, provider_id)
            if await _audit_exists(session, tenant_id, action, idempotency_key):
                return _provider_view(current, replay=True)
            ref = await _store_provider_key(
                session,
                _secret_store(store),
                tenant_id,
                auth.workspace_id,
                current.credential_ref,
                key,
            )
            row = (
                await session.execute(
                    text(
                        "UPDATE ai_provider_configs SET credential_ref = :ref, "
                        "version = version + 1, updated_at = now() "
                        "WHERE tenant_id = :t AND id = :id "
                        f"RETURNING {_PROVIDER_COLUMNS}"
                    ),
                    {"ref": ref, "t": tenant_id, "id": provider_id},
                )
            ).one()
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
    except SecretStoreError as exc:
        raise GatewayServiceError("secret_store_unavailable", status=503) from exc


async def delete_provider(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    provider_id: UUID,
    idempotency_key: str,
    store: SecretStore | None = None,
) -> None:
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    action = "ai_provider.deleted"
    async with tenant_transaction(session, tenant_id):
        if await _audit_exists(session, tenant_id, action, idempotency_key):
            return
        deleted_row = (
            await session.execute(
                text(
                    "DELETE FROM ai_provider_configs WHERE tenant_id = :t AND id = :id "
                    "RETURNING credential_ref"
                ),
                {"t": tenant_id, "id": provider_id},
            )
        ).one_or_none()
        if deleted_row is None:
            raise GatewayServiceError("provider_not_found", status=404)
        # The stored key is destroyed with its provider, in the same transaction.
        await _drop_replaced_secret(
            session, _secret_store(store), tenant_id, deleted_row.credential_ref, None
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


def target_from_row(row: Any) -> ProviderTarget:
    return ProviderTarget(
        id=row.id,
        connector_type=row.connector_type,
        base_url=row.base_url,
        credential_ref=row.credential_ref,
        billing_mode=BillingMode(row.billing_mode),
        locality=Locality(row.locality),
        extra={str(k): str(v) for k, v in _json(row.settings).items()},
    )


async def resolve_credentials(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID | None,
    targets: Iterable[ProviderTarget],
    store: SecretStore | None = None,
) -> dict[str, str]:
    """Decrypt the stored keys of ``targets`` inside a tenant-scoped transaction.

    Reads are filtered by RLS *and* ``tenant_id``, and the tenant id is bound into the AES-GCM
    AAD, so a reference copied from another organization never resolves. A key that cannot be
    read is simply omitted: the connector then fails with ``credential_unavailable``.
    Must be called with no transaction open on ``session``.
    """
    refs = {
        t.credential_ref for t in targets if t.credential_ref and is_secret_ref(t.credential_ref)
    }
    if not refs:
        return {}
    resolved: dict[str, str] = {}
    secrets = _secret_store(store)
    async with tenant_transaction(session, tenant_id, workspace_id):
        for ref in sorted(refs):
            try:
                value = await secrets.get_secret(
                    session, tenant_id, parse_secret_ref(ref), AI_KEY_PURPOSE
                )
                resolved[ref] = value.decode()
            except (CredentialReferenceError, SecretStoreError, UnicodeDecodeError) as exc:
                logger.warning("ai provider key unreadable: %s", type(exc).__name__)
    return resolved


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
    store: SecretStore | None = None,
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
    target = target_from_row(row)
    resolved = await resolve_credentials(session, tenant_id, auth.workspace_id, [target], store)
    with credential_scope(resolved):
        report = await connector.health(target)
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
        await record_health_check(
            session,
            tenant_id,
            provider_id,
            healthy=report.healthy,
            latency_ms=report.latency_ms,
            detail=report.detail,
            source="manual",
            history_days=get_settings().ai_health_history_days,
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
    monthly_spend_cap_usd: Decimal | None = None
    month_spend_usd: Decimal = Decimal(0)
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
        monthly_spend_cap_usd=row.monthly_spend_cap_usd,
        allowed_classifications=[DataClassification(c) for c in _json(row.allowed_classifications)],
        redact_emails=row.redact_emails,
        version=row.version,
        idempotent_replay=replay,
    )


async def _month_spend(session: AsyncSession, tenant_id: UUID) -> Decimal:
    """Estimated spend of succeeded requests this UTC month (embeddings are not ledgered)."""
    value = (
        await session.execute(
            text(
                "SELECT COALESCE(sum(cost_estimate_usd), 0) FROM ai_requests "
                "WHERE tenant_id = :t AND outcome = 'succeeded' "
                "AND created_at >= date_trunc('month', now() AT TIME ZONE 'utc') "
                "AT TIME ZONE 'utc'"
            ),
            {"t": tenant_id},
        )
    ).scalar_one()
    return Decimal(value)


async def _read_policy(
    session: AsyncSession, tenant_id: UUID, *, with_spend: bool = False
) -> AIPolicyView:
    row = (
        await session.execute(
            text(
                "SELECT tenant_id, zero_cost_mode, monthly_spend_cap_usd, "
                "allowed_classifications, redact_emails, version "
                "FROM ai_policy WHERE tenant_id = :tenant_id"
            ),
            {"tenant_id": tenant_id},
        )
    ).one_or_none()
    view = _default_policy(tenant_id) if row is None else _policy_view(row)
    needs_spend = with_spend or (not view.zero_cost_mode and view.monthly_spend_cap_usd is not None)
    if needs_spend:
        view = view.model_copy(update={"month_spend_usd": await _month_spend(session, tenant_id)})
    return view


def routing_policy(policy: AIPolicyView, settings: Settings) -> RoutingPolicy:
    return RoutingPolicy(
        zero_cost_mode=policy.zero_cost_mode,
        allowed_classifications=frozenset(policy.allowed_classifications),
        allowance_max_age=timedelta(seconds=settings.ai_allowance_max_age_seconds),
        monthly_spend_cap_usd=policy.monthly_spend_cap_usd,
        month_spend_usd=policy.month_spend_usd,
    )


async def get_policy(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> AIPolicyView:
    await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    async with tenant_transaction(session, tenant_id):
        return await _read_policy(session, tenant_id, with_spend=True)


_POLICY_ACTIONS = (
    "ai_policy.updated",
    "ai_policy.zero_cost_disabled",
    "ai_policy.zero_cost_enabled",
)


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
    monthly_spend_cap_usd: Decimal | None = None,
    acknowledge_paid_providers: bool = False,
    allow_uncapped_spend: bool = False,
) -> AIPolicyView:
    """Update the tenant AI policy.

    Zero-cost mode is on by default. Turning it off is a conscious, audited act: the caller must
    acknowledge that paid providers become eligible and either set a monthly spend cap or
    explicitly accept uncapped spend.
    """
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    params = {
        "tenant_id": tenant_id,
        "zero": zero_cost_mode,
        "cap": monthly_spend_cap_usd,
        "classes": json.dumps([c.value for c in dict.fromkeys(allowed_classifications)]),
        "emails": redact_emails,
        "expected": expected_version,
    }
    async with tenant_transaction(session, tenant_id):
        replay_row = (
            await session.execute(
                text(
                    "SELECT 1 FROM audit_events WHERE tenant_id = :t AND idempotency_key = :key "
                    "AND action = ANY(:actions)"
                ),
                {"t": tenant_id, "key": idempotency_key, "actions": list(_POLICY_ACTIONS)},
            )
        ).first()
        if replay_row is not None:
            replay = await _read_policy(session, tenant_id, with_spend=True)
            return replay.model_copy(update={"idempotent_replay": True})
        current = await _read_policy(session, tenant_id)
        if current.version != expected_version:
            raise GatewayServiceError("version_conflict", status=409)
        if monthly_spend_cap_usd is not None and monthly_spend_cap_usd <= 0:
            raise GatewayServiceError("invalid_spend_cap")
        if not zero_cost_mode:
            raising_risk = current.zero_cost_mode or (
                monthly_spend_cap_usd is None and current.monthly_spend_cap_usd is not None
            )
            if raising_risk and not acknowledge_paid_providers:
                raise GatewayServiceError("paid_providers_acknowledgement_required")
            if monthly_spend_cap_usd is None and not allow_uncapped_spend and raising_risk:
                raise GatewayServiceError("spend_cap_or_uncapped_acceptance_required")
        action = "ai_policy.updated"
        if current.zero_cost_mode and not zero_cost_mode:
            action = "ai_policy.zero_cost_disabled"
        elif not current.zero_cost_mode and zero_cost_mode:
            action = "ai_policy.zero_cost_enabled"
        returning = (
            "RETURNING tenant_id, zero_cost_mode, monthly_spend_cap_usd, "
            "allowed_classifications, redact_emails, version"
        )
        if current.version == 0:
            statement = (
                "INSERT INTO ai_policy (tenant_id, zero_cost_mode, monthly_spend_cap_usd, "
                "allowed_classifications, redact_emails, version) VALUES (:tenant_id, :zero, "
                f":cap, CAST(:classes AS jsonb), :emails, 1) {returning}"
            )
        else:
            statement = (
                "UPDATE ai_policy SET zero_cost_mode = :zero, monthly_spend_cap_usd = :cap, "
                "allowed_classifications = CAST(:classes AS jsonb), redact_emails = :emails, "
                "version = version + 1, updated_at = now() WHERE tenant_id = :tenant_id "
                f"AND version = :expected {returning}"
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


class AgentTarget(BaseModel):
    model_config = ConfigDict(frozen=True)

    provider_config_id: UUID
    model: str | None = Field(default=None, max_length=200)


class AgentRouteView(BaseModel):
    agent_key: str
    provider_config_id: UUID
    model: str | None
    fallbacks: list[AgentTarget] = Field(default_factory=list)
    version: int


_ROUTE_COLUMNS = "id, agent_key, provider_config_id, model, fallbacks, version"


def _route_view(row: Any) -> AgentRouteView:
    return AgentRouteView(
        agent_key=row.agent_key,
        provider_config_id=row.provider_config_id,
        model=row.model,
        fallbacks=[AgentTarget.model_validate(f) for f in _json(row.fallbacks)],
        version=row.version,
    )


def _pin_from_row(row: Any) -> AgentPin:
    fallbacks = []
    for item in _json(row.fallbacks):
        try:
            target = AgentTarget.model_validate(item)
        except ValidationError:
            continue  # an unreadable fallback is dropped; the primary still applies
        fallbacks.append(AgentPin(target.provider_config_id, target.model))
    return AgentPin(row.provider_config_id, row.model, tuple(fallbacks))


async def list_agent_routes(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> list[AgentRouteView]:
    await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    async with tenant_transaction(session, tenant_id):
        rows = (
            await session.execute(
                text(
                    f"SELECT {_ROUTE_COLUMNS} FROM ai_agent_routes "
                    "WHERE tenant_id = :t ORDER BY agent_key"
                ),
                {"t": tenant_id},
            )
        ).all()
    return [_route_view(row) for row in rows]


async def _validate_assignment(
    session: AsyncSession,
    tenant_id: UUID,
    primary: AgentTarget,
    fallbacks: tuple[AgentTarget, ...],
) -> None:
    if len(fallbacks) > MAX_FALLBACKS:
        raise GatewayServiceError("too_many_fallbacks")
    targets = (primary, *fallbacks)
    if len({(t.provider_config_id, t.model) for t in targets}) != len(targets):
        raise GatewayServiceError("duplicate_assignment_target")
    rows = (
        await session.execute(
            text(
                "SELECT id, models FROM ai_provider_configs WHERE tenant_id = :t AND id = ANY(:ids)"
            ),
            {"t": tenant_id, "ids": list({t.provider_config_id for t in targets})},
        )
    ).all()
    offered = {row.id: {m["id"] for m in _json(row.models)} for row in rows}
    for target in targets:
        if target.provider_config_id not in offered:
            raise GatewayServiceError("provider_not_found", status=404)
        models = offered[target.provider_config_id]
        if target.model is not None and models and target.model not in models:
            raise GatewayServiceError("model_not_offered_by_provider")


async def put_agent_route(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    agent_key: str,
    provider_config_id: UUID,
    model: str | None,
    idempotency_key: str,
    fallbacks: tuple[AgentTarget, ...] = (),
    expected_version: int | None = None,
) -> AgentRouteView:
    """Assign a primary provider/model and ordered fallbacks to an agent (versioned, audited)."""
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    action = "ai_agent_route.pinned"
    primary = AgentTarget(provider_config_id=provider_config_id, model=model)
    try:
        async with tenant_transaction(session, tenant_id):
            current = (
                await session.execute(
                    text(
                        f"SELECT {_ROUTE_COLUMNS} FROM ai_agent_routes "
                        "WHERE tenant_id = :t AND agent_key = :a"
                    ),
                    {"t": tenant_id, "a": agent_key},
                )
            ).one_or_none()
            if await _audit_exists(session, tenant_id, action, idempotency_key):
                if current is not None:
                    return _route_view(current)
            if expected_version is not None and (
                (current.version if current is not None else 0) != expected_version
            ):
                raise GatewayServiceError("version_conflict", status=409)
            await _validate_assignment(session, tenant_id, primary, fallbacks)
            row = (
                await session.execute(
                    text(
                        "INSERT INTO ai_agent_routes (id, tenant_id, agent_key, "
                        "provider_config_id, model, fallbacks, version) VALUES "
                        "(:id, :t, :a, :p, :m, CAST(:f AS jsonb), 1) "
                        "ON CONFLICT (tenant_id, agent_key) DO UPDATE SET "
                        "provider_config_id = EXCLUDED.provider_config_id, "
                        "model = EXCLUDED.model, fallbacks = EXCLUDED.fallbacks, "
                        "version = ai_agent_routes.version + 1, "
                        f"updated_at = now() RETURNING {_ROUTE_COLUMNS}"
                    ),
                    {
                        "id": uuid4(),
                        "t": tenant_id,
                        "a": agent_key,
                        "p": provider_config_id,
                        "m": model,
                        "f": json.dumps([f.model_dump(mode="json") for f in fallbacks]),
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
            return _route_view(row)
    except IntegrityError as exc:
        raise GatewayServiceError("provider_not_found", status=404) from exc


async def delete_agent_route(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    agent_key: str,
    idempotency_key: str,
) -> None:
    """Return an agent to automatic routing (router scoring across all eligible providers)."""
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    action = "ai_agent_route.cleared"
    async with tenant_transaction(session, tenant_id):
        if await _audit_exists(session, tenant_id, action, idempotency_key):
            return
        deleted = (
            await session.execute(
                text(
                    "DELETE FROM ai_agent_routes WHERE tenant_id = :t AND agent_key = :a "
                    "RETURNING id"
                ),
                {"t": tenant_id, "a": agent_key},
            )
        ).one_or_none()
        if deleted is None:
            raise GatewayServiceError("agent_route_not_found", status=404)
        await _audit(
            session,
            tenant_id=tenant_id,
            workspace_id=auth.workspace_id,
            actor=auth.user_id,
            action=action,
            resource_type="ai_agent_route",
            resource_id=deleted.id,
            idempotency_key=idempotency_key,
        )


# --------------------------------------------------------------------------- probe / discovery


class DiscoveredModel(BaseModel):
    model: ModelSpec
    limits_known: bool


class ProbeView(BaseModel):
    healthy: bool
    latency_ms: int
    detail: str
    models: list[DiscoveredModel] = Field(default_factory=list)
    discovery: str = "unsupported"


def _enrich_discovered(preset_key: str | None, specs: Iterable[ModelSpec]) -> list[DiscoveredModel]:
    """Prefer catalog limits for known ids; flag models whose limits are only a default."""
    out: list[DiscoveredModel] = []
    for spec in specs:
        known = preset_model_for(preset_key, spec.id)
        if known is not None:
            out.append(
                DiscoveredModel(
                    model=spec.model_copy(
                        update={
                            "context_tokens": known.context_tokens,
                            "max_output_tokens": known.max_output_tokens or spec.max_output_tokens,
                            "capabilities": known.capabilities,
                        }
                    ),
                    limits_known=True,
                )
            )
        else:
            out.append(DiscoveredModel(model=spec, limits_known=spec.context_tokens != 8_192))
    return sorted(out, key=lambda m: m.model.id)


async def _run_probe(
    runtime: GatewayRuntime,
    target: ProviderTarget,
    resolved: dict[str, str],
    preset_key: str | None,
    *,
    discover: bool,
) -> ProbeView:
    connector = runtime.registry.get(target.connector_type)
    models: list[DiscoveredModel] = []
    discovery = "unsupported"
    with credential_scope(resolved):
        report = await connector.health(target)
        if report.healthy and discover and connector.manifest.supports_model_discovery:
            preset = get_preset(preset_key)
            if preset is not None and not preset.supports_discovery:
                discovery = "unsupported"
            else:
                try:
                    discovered = await connector.discover_models(target)
                    models = _enrich_discovered(preset_key, discovered)
                    discovery = "ok" if models else "empty"
                except GatewayError as error:
                    discovery = error.message
    return ProbeView(
        healthy=report.healthy,
        latency_ms=report.latency_ms,
        detail=report.detail,
        models=models,
        discovery=discovery,
    )


async def probe_provider(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    connector_type: str,
    manifest: ConnectorManifest | None,
    payload: ProviderInput,
    idempotency_key: str,
    settings: Settings,
    runtime: GatewayRuntime,
) -> ProbeView:
    """Test a provider configuration before it is saved. Nothing is persisted; the key lives in
    memory for this call only. The attempt is audited (never with key material)."""
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    if manifest is None:
        raise GatewayServiceError("unknown_connector_type")
    validated = _validate_provider(manifest, payload, settings, tenant_id)
    ref = validated.credential_ref
    resolved: dict[str, str] = {}
    if validated.api_key is not None:
        ref = make_secret_ref(uuid4())
        resolved[ref] = validated.api_key
    target = ProviderTarget(
        id=uuid4(),
        connector_type=connector_type,
        base_url=validated.base_url,
        credential_ref=ref,
        billing_mode=validated.billing_mode,
        locality=validated.locality,
        extra=validated.settings,
    )
    view = await _run_probe(runtime, target, resolved, validated.preset_key, discover=True)
    async with tenant_transaction(session, tenant_id):
        await _audit(
            session,
            tenant_id=tenant_id,
            workspace_id=auth.workspace_id,
            actor=auth.user_id,
            action="ai_provider.probed",
            resource_type="ai_provider_probe",
            resource_id=target.id,
            idempotency_key=idempotency_key,
        )
    return view


async def discover_provider_models(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    provider_id: UUID,
    idempotency_key: str,
    runtime: GatewayRuntime,
    store: SecretStore | None = None,
) -> ProbeView:
    """List the models a saved provider offers (not persisted; the admin selects and saves)."""
    auth = await authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    async with tenant_transaction(session, tenant_id):
        row = await _load_provider(session, tenant_id, provider_id)
    target = target_from_row(row)
    resolved = await resolve_credentials(session, tenant_id, auth.workspace_id, [target], store)
    view = await _run_probe(runtime, target, resolved, row.preset_key, discover=True)
    async with tenant_transaction(session, tenant_id):
        await _audit(
            session,
            tenant_id=tenant_id,
            workspace_id=auth.workspace_id,
            actor=auth.user_id,
            action="ai_provider.models_discovered",
            resource_type="ai_provider_config",
            resource_id=provider_id,
            idempotency_key=idempotency_key,
        )
    return view


# --------------------------------------------------------------------------- routing inputs


async def load_routing_inputs(
    session: AsyncSession, tenant_id: UUID, agent_key: str
) -> tuple[AIPolicyView, list[Any], AgentPin | None]:
    """Policy, enabled providers and the agent's assignment. Call inside a tenant transaction."""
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
                "SELECT provider_config_id, model, fallbacks FROM ai_agent_routes "
                "WHERE tenant_id = :t AND agent_key = :a"
            ),
            {"t": tenant_id, "a": agent_key},
        )
    ).one_or_none()
    return policy, list(rows), _pin_from_row(pin_row) if pin_row else None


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
    secret_store: SecretStore | None = None,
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
        policy, rows, pin = await load_routing_inputs(session, tenant_id, request.agent_key)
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
        routing_policy(policy, settings),
        candidates,
        input_tokens=estimate_input_tokens(request),
        now=datetime.now(UTC),
        pin=pin,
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
        # Keys are decrypted only now, for the providers that may actually be called, inside a
        # tenant-scoped transaction; they live in this call's context and nowhere else.
        resolved = await resolve_credentials(
            session,
            tenant_id,
            workspace_id,
            [targets[c.candidate.provider_config_id] for c in decision.ranked],
            secret_store,
        )
        with credential_scope(resolved):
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
