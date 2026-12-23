"""Zero-click bundled local brain (ADR-052).

A deployment that bundles a local runtime (``AURA_AI_BUNDLED_LOCAL_BRAIN_URL``, for example the
self-hosted Ollama container) gives every organization that has no AI provider a "Local AI
(Ollama)" provider with the models the runtime reports. Each organization is offered it at most
once: ``organizations.ai_bundled_brain_provisioned_at`` is set in the same transaction as the
provider row, so a provider an admin later deletes is never re-added. Organizations that already
hold any provider are never touched. No agent route is pinned: the router uses every eligible
provider when an agent has no pin.

Nothing here raises into callers: an unreachable runtime or an empty model list is logged and the
organization stays eligible for the next attempt.
"""

import logging
from collections import Counter
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.config import DeploymentModel, Settings
from app.core.tenancy import RUNTIME_DATABASE_ROLE, tenant_transaction
from app.gateway.connectors.base import ProviderTarget
from app.gateway.connectors.ollama import MANIFEST
from app.gateway.contracts import BillingMode, GatewayError, Locality, ModelSpec
from app.gateway.executor import GatewayRuntime
from app.gateway.netpolicy import BaseUrlError, validate_base_url
from app.gateway.service import (
    ProviderInput,
    _audit,
    _provider_params,
    _validate_provider,
)

logger = logging.getLogger("aura.gateway.bundled")

BUNDLED_PROVIDER_NAME = "Local AI (Ollama)"
BUNDLED_IDEMPOTENCY_KEY = "bundled-local-brain"
BUNDLED_AUDIT_ACTION = "ai_provider.bundled_provisioned"
DEFAULT_BATCH = 500


def bundled_base_url(settings: Settings) -> str | None:
    """The validated bundled runtime URL, or None when the feature is off or not allowed."""
    if not settings.ai_bundled_local_brain_url:
        return None
    if settings.deployment_model is DeploymentModel.CLOUD_SAAS:
        return None
    try:
        return validate_base_url(
            settings.ai_bundled_local_brain_url,
            allow_private_hosts=settings.ai_private_hosts_allowed,
            production=settings.environment == "production",
            internal_hosts=settings.ai_internal_hosts,
        )
    except BaseUrlError:
        logger.warning("bundled local brain url rejected by network policy")
        return None


async def discover_bundled_models(
    settings: Settings, runtime: GatewayRuntime
) -> tuple[str, tuple[ModelSpec, ...]] | None:
    """(base_url, models) from the runtime, or None when disabled, unreachable or empty."""
    base_url = bundled_base_url(settings)
    if base_url is None:
        return None
    target = ProviderTarget(
        id=uuid4(),
        connector_type=MANIFEST.connector_type,
        base_url=base_url,
        credential_ref=None,
        billing_mode=BillingMode.LOCAL_NO_INCREMENTAL_COST,
        locality=Locality.LOCAL,
    )
    try:
        models = await runtime.registry.get(MANIFEST.connector_type).discover_models(target)
    except GatewayError as error:
        logger.info("bundled local brain not reachable yet: %s", error.message)
        return None
    except Exception as exc:  # discovery must never break org creation, deploy or beat
        logger.warning("bundled local brain discovery failed: %s", type(exc).__name__)
        return None
    if not models:
        logger.info("bundled local brain reports no models yet")
        return None
    return base_url, models


async def provision_organization(
    session_factory: async_sessionmaker[AsyncSession],
    settings: Settings,
    tenant_id: UUID,
    base_url: str,
    models: tuple[ModelSpec, ...],
) -> str:
    """Create the bundled provider for one organization. Returns the outcome label."""
    payload = ProviderInput(
        display_name=BUNDLED_PROVIDER_NAME,
        base_url=base_url,
        preset_key="ollama",
        models=models,
        enabled=True,
    )
    try:
        validated = _validate_provider(MANIFEST, payload, settings, tenant_id)
    except Exception as exc:
        logger.warning("bundled local brain config invalid: %s", type(exc).__name__)
        return "invalid"
    params = _provider_params(validated, payload)
    provider_id = uuid4()
    try:
        async with session_factory() as session:
            async with tenant_transaction(session, tenant_id):
                # Atomic claim: only one caller wins, and the marker commits with the provider.
                claimed = (
                    await session.execute(
                        text(
                            "UPDATE organizations SET ai_bundled_brain_provisioned_at = now() "
                            "WHERE id = :t AND status = 'active' "
                            "AND ai_bundled_brain_provisioned_at IS NULL "
                            "RETURNING COALESCE(creation_user_id, (SELECT user_id FROM "
                            "memberships WHERE tenant_id = :t AND role = 'owner' "
                            "AND status = 'active' ORDER BY created_at, id LIMIT 1)) AS actor"
                        ),
                        {"t": tenant_id},
                    )
                ).one_or_none()
                if claimed is None:
                    return "skipped_already_provisioned"
                existing = (
                    await session.execute(
                        text("SELECT 1 FROM ai_provider_configs WHERE tenant_id = :t LIMIT 1"),
                        {"t": tenant_id},
                    )
                ).first()
                if existing is not None:
                    return "skipped_has_provider"  # marker still commits: choice respected
                workspace_id = (
                    await session.execute(
                        text(
                            "SELECT id FROM workspaces WHERE tenant_id = :t "
                            "ORDER BY created_at, id LIMIT 1"
                        ),
                        {"t": tenant_id},
                    )
                ).scalar_one_or_none()
                if workspace_id is None or claimed.actor is None:
                    raise _Rollback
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
                        "CAST(:settings AS jsonb), :preset_key)"
                    ),
                    {
                        **params,
                        "id": provider_id,
                        "tenant_id": tenant_id,
                        "connector_type": MANIFEST.connector_type,
                        "key": BUNDLED_IDEMPOTENCY_KEY,
                    },
                )
                await _audit(
                    session,
                    tenant_id=tenant_id,
                    workspace_id=workspace_id,
                    actor=claimed.actor,
                    action=BUNDLED_AUDIT_ACTION,
                    resource_type="ai_provider_config",
                    resource_id=provider_id,
                    idempotency_key=BUNDLED_IDEMPOTENCY_KEY,
                )
    except _Rollback:
        return "skipped_no_workspace"
    except (IntegrityError, SQLAlchemyError) as exc:
        logger.warning("bundled local brain insert failed: %s", type(exc).__name__)
        return "error"
    return "provisioned"


class _Rollback(Exception):
    """Aborts the transaction (and the provisioning marker) without being an error."""


async def provision_tenant(
    session_factory: async_sessionmaker[AsyncSession],
    settings: Settings,
    runtime: GatewayRuntime,
    tenant_id: UUID,
) -> str:
    """Discover then provision one organization (the Celery task entry point)."""
    discovered = await discover_bundled_models(settings, runtime)
    if discovered is None:
        return "unavailable"
    return await provision_organization(session_factory, settings, tenant_id, *discovered)


async def provision_awaiting(
    session_factory: async_sessionmaker[AsyncSession],
    settings: Settings,
    runtime: GatewayRuntime,
    *,
    limit: int = DEFAULT_BATCH,
) -> Counter[str]:
    """Provision every organization that was never offered the brain and has no provider.

    Discovery runs once; identifiers come from a SECURITY DEFINER function so no cross-tenant
    read is needed. Idempotent: each organization is claimed atomically.
    """
    counts: Counter[str] = Counter()
    if bundled_base_url(settings) is None:
        counts["disabled"] += 1
        return counts
    discovered = await discover_bundled_models(settings, runtime)
    if discovered is None:
        counts["unavailable"] += 1
        return counts
    try:
        async with session_factory() as session, session.begin():
            await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
            tenant_ids = (
                (
                    await session.execute(
                        text("SELECT tenant_id FROM orgs_awaiting_bundled_brain(:n)"),
                        {"n": limit},
                    )
                )
                .scalars()
                .all()
            )
    except SQLAlchemyError as exc:
        logger.warning("bundled local brain discovery query failed: %s", type(exc).__name__)
        counts["error"] += 1
        return counts
    for tenant_id in tenant_ids:
        counts[await provision_organization(session_factory, settings, tenant_id, *discovered)] += 1
    return counts
