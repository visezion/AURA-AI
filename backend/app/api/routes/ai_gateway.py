from collections.abc import AsyncIterator
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import request_identity as product_identity
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError, Permission
from app.core.cache import get_cache
from app.core.config import Settings, get_settings
from app.core.database import get_database_session
from app.core.entitlements import EntitlementDeniedError, IdempotencyConflictError
from app.gateway import service
from app.gateway.connectors import ConnectorTimeouts, build_registry
from app.gateway.contracts import (
    Capability,
    ConnectorManifest,
    DataClassification,
    ErrorKind,
    GatewayError,
    GatewayRequest,
    GatewayResult,
    LatencyTarget,
    Message,
    QualityTarget,
)
from app.gateway.credentials import CredentialBroker
from app.gateway.executor import GatewayRuntime
from app.gateway.resilience import CircuitBreaker, ValkeyCircuitStateStore
from app.knowledge.safefetch import build_guarded_client

router = APIRouter(tags=["ai-gateway"])

IdentityDep = Annotated[IdentityPrincipal, Depends(product_identity)]
SessionDep = Annotated[AsyncSession, Depends(get_database_session)]
SettingsDep = Annotated[Settings, Depends(get_settings)]
IdempotencyKey = Annotated[str, Header(alias="Idempotency-Key", min_length=1, max_length=120)]

_GATEWAY_STATUS = {
    ErrorKind.POLICY_BLOCKED: 403,
    ErrorKind.QUOTA: 429,
    ErrorKind.INVALID_REQUEST: 422,
    ErrorKind.UNSUPPORTED_CAPABILITY: 422,
    ErrorKind.AUTH: 502,
    ErrorKind.TRANSIENT: 502,
    ErrorKind.RATE_LIMITED: 503,
    ErrorKind.UNAVAILABLE: 503,
}


async def get_gateway_runtime(settings: SettingsDep) -> AsyncIterator[GatewayRuntime]:
    client = build_guarded_client(30.0, allow_private=settings.ai_private_hosts_allowed, headers={})
    try:
        registry = build_registry(
            client,
            CredentialBroker(tuple(settings.ai_credential_env_prefixes)),
            ConnectorTimeouts(
                connect=settings.ai_connect_timeout_seconds,
                read=settings.ai_request_timeout_seconds,
            ),
            include_fake=settings.ai_fake_connector_allowed,
        )
        breaker = CircuitBreaker(
            ValkeyCircuitStateStore(get_cache()),
            failure_threshold=settings.ai_circuit_failure_threshold,
            open_seconds=settings.ai_circuit_open_seconds,
        )
        yield GatewayRuntime(
            registry=registry,
            breaker=breaker,
            max_retries=settings.ai_max_retries,
            max_failover_providers=settings.ai_max_failover_providers,
        )
    finally:
        await client.aclose()


RuntimeDep = Annotated[GatewayRuntime, Depends(get_gateway_runtime)]


def _key(value: str) -> str:
    stripped = value.strip()
    if not stripped:
        raise HTTPException(422, detail={"code": "invalid_idempotency_key"})
    return stripped


def _gateway_http_error(error: GatewayError) -> HTTPException:
    headers = (
        {"Retry-After": str(int(error.retry_after))} if error.retry_after is not None else None
    )
    detail: dict[str, object] = {"code": error.kind.value, "message": error.message}
    if error.explanation is not None:
        detail["route"] = error.explanation.model_dump(mode="json")
    return HTTPException(_GATEWAY_STATUS[error.kind], detail=detail, headers=headers)


async def _guard(awaitable):
    try:
        return await awaitable
    except AuthorizationDeniedError as exc:
        raise HTTPException(403, detail={"code": "access_denied"}) from exc
    except service.GatewayServiceError as exc:
        detail = {"code": exc.code}
        if exc.detail:
            detail["message"] = exc.detail
        raise HTTPException(exc.status, detail=detail) from exc
    except EntitlementDeniedError as exc:
        raise HTTPException(403, detail={"code": exc.code}) from exc
    except IdempotencyConflictError as exc:
        raise HTTPException(409, detail={"code": "idempotency_conflict"}) from exc
    except GatewayError as exc:
        raise _gateway_http_error(exc) from exc


# ------------------------------------------------------------------ providers


class ProviderCreate(service.ProviderInput):
    connector_type: str = Field(min_length=1, max_length=40)


class ProviderUpdate(service.ProviderInput):
    expected_version: int = Field(ge=1)


@router.get("/tenants/{tenant_id}/ai/connectors", response_model=list[ConnectorManifest])
async def list_connectors(
    tenant_id: UUID, identity: IdentityDep, session: SessionDep, runtime: RuntimeDep
) -> list[ConnectorManifest]:
    await _guard(
        service.authorize_tenant_permission(session, identity, tenant_id, Permission.AI_MANAGE)
    )
    return runtime.registry.manifests()


@router.post(
    "/tenants/{tenant_id}/ai/providers",
    response_model=service.ProviderView,
    status_code=status.HTTP_201_CREATED,
)
async def create_provider(
    tenant_id: UUID,
    payload: ProviderCreate,
    response: Response,
    identity: IdentityDep,
    session: SessionDep,
    runtime: RuntimeDep,
    settings: SettingsDep,
    idempotency_key: IdempotencyKey,
) -> service.ProviderView:
    manifest = (
        runtime.registry.get(payload.connector_type).manifest
        if payload.connector_type in runtime.registry
        else None
    )
    view = await _guard(
        service.create_provider(
            session,
            identity,
            tenant_id,
            payload.connector_type,
            manifest,
            service.ProviderInput.model_validate(payload.model_dump(exclude={"connector_type"})),
            _key(idempotency_key),
            settings,
        )
    )
    if view.idempotent_replay:
        response.status_code = status.HTTP_200_OK
    return view


@router.get("/tenants/{tenant_id}/ai/providers", response_model=list[service.ProviderView])
async def list_providers(
    tenant_id: UUID, identity: IdentityDep, session: SessionDep
) -> list[service.ProviderView]:
    return await _guard(service.list_providers(session, identity, tenant_id))


@router.get("/tenants/{tenant_id}/ai/providers/{provider_id}", response_model=service.ProviderView)
async def get_provider(
    tenant_id: UUID, provider_id: UUID, identity: IdentityDep, session: SessionDep
) -> service.ProviderView:
    return await _guard(service.get_provider(session, identity, tenant_id, provider_id))


@router.put("/tenants/{tenant_id}/ai/providers/{provider_id}", response_model=service.ProviderView)
async def update_provider(
    tenant_id: UUID,
    provider_id: UUID,
    payload: ProviderUpdate,
    identity: IdentityDep,
    session: SessionDep,
    runtime: RuntimeDep,
    settings: SettingsDep,
    idempotency_key: IdempotencyKey,
) -> service.ProviderView:
    def manifest_lookup(connector_type: str) -> ConnectorManifest | None:
        return (
            runtime.registry.get(connector_type).manifest
            if connector_type in runtime.registry
            else None
        )

    return await _guard(
        service.update_provider(
            session,
            identity,
            tenant_id,
            provider_id,
            manifest_lookup,
            service.ProviderInput.model_validate(payload.model_dump(exclude={"expected_version"})),
            payload.expected_version,
            _key(idempotency_key),
            settings,
        )
    )


@router.delete(
    "/tenants/{tenant_id}/ai/providers/{provider_id}", status_code=status.HTTP_204_NO_CONTENT
)
async def delete_provider(
    tenant_id: UUID,
    provider_id: UUID,
    identity: IdentityDep,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> Response:
    await _guard(
        service.delete_provider(session, identity, tenant_id, provider_id, _key(idempotency_key))
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/tenants/{tenant_id}/ai/providers/{provider_id}/health", response_model=service.HealthView
)
async def provider_health(
    tenant_id: UUID,
    provider_id: UUID,
    identity: IdentityDep,
    session: SessionDep,
    runtime: RuntimeDep,
    idempotency_key: IdempotencyKey,
) -> service.HealthView:
    return await _guard(
        service.check_provider_health(
            session, identity, tenant_id, provider_id, _key(idempotency_key), runtime
        )
    )


# ------------------------------------------------------------------ policy and pins


class AIPolicyUpdate(BaseModel):
    model_config = ConfigDict(frozen=True)

    zero_cost_mode: bool
    allowed_classifications: tuple[DataClassification, ...] = Field(min_length=1)
    redact_emails: bool = False
    expected_version: int = Field(ge=0)


@router.get("/tenants/{tenant_id}/ai-policy", response_model=service.AIPolicyView)
async def get_ai_policy(
    tenant_id: UUID, identity: IdentityDep, session: SessionDep
) -> service.AIPolicyView:
    return await _guard(service.get_policy(session, identity, tenant_id))


@router.put("/tenants/{tenant_id}/ai-policy", response_model=service.AIPolicyView)
async def put_ai_policy(
    tenant_id: UUID,
    payload: AIPolicyUpdate,
    identity: IdentityDep,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> service.AIPolicyView:
    return await _guard(
        service.put_policy(
            session,
            identity,
            tenant_id,
            zero_cost_mode=payload.zero_cost_mode,
            allowed_classifications=payload.allowed_classifications,
            redact_emails=payload.redact_emails,
            expected_version=payload.expected_version,
            idempotency_key=_key(idempotency_key),
        )
    )


class AgentRoutePin(BaseModel):
    provider_config_id: UUID
    model: str | None = Field(default=None, max_length=200)


@router.get("/tenants/{tenant_id}/ai/agent-routes", response_model=list[service.AgentRouteView])
async def list_agent_routes(
    tenant_id: UUID, identity: IdentityDep, session: SessionDep
) -> list[service.AgentRouteView]:
    return await _guard(service.list_agent_routes(session, identity, tenant_id))


@router.put(
    "/tenants/{tenant_id}/ai/agent-routes/{agent_key}", response_model=service.AgentRouteView
)
async def put_agent_route(
    tenant_id: UUID,
    agent_key: Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9_.-]*$", max_length=80)],
    payload: AgentRoutePin,
    identity: IdentityDep,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> service.AgentRouteView:
    return await _guard(
        service.put_agent_route(
            session,
            identity,
            tenant_id,
            agent_key,
            payload.provider_config_id,
            payload.model,
            _key(idempotency_key),
        )
    )


# ------------------------------------------------------------------ generate


class GenerateBody(BaseModel):
    model_config = ConfigDict(frozen=True, str_strip_whitespace=True)

    agent_key: str = Field(min_length=1, max_length=80, pattern=r"^[a-z0-9][a-z0-9_.-]*$")
    task_class: str = Field(min_length=1, max_length=80, pattern=r"^[a-z0-9][a-z0-9_.-]*$")
    capabilities: tuple[Capability, ...] = (Capability.TEXT,)
    data_classification: DataClassification = DataClassification.INTERNAL
    messages: tuple[Message, ...] = Field(min_length=1, max_length=200)
    max_output_tokens: int = Field(default=1024, ge=1, le=131_072)
    temperature: float = Field(default=0.2, ge=0.0, le=2.0)
    latency_target: LatencyTarget = LatencyTarget.BALANCED
    quality_target: QualityTarget = QualityTarget.STANDARD


@router.post(
    "/tenants/{tenant_id}/workspaces/{workspace_id}/ai/generate", response_model=GatewayResult
)
async def generate(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: GenerateBody,
    response: Response,
    identity: IdentityDep,
    session: SessionDep,
    runtime: RuntimeDep,
    settings: SettingsDep,
    idempotency_key: IdempotencyKey,
) -> GatewayResult:
    request = GatewayRequest(
        tenant_id=tenant_id,
        workspace_id=workspace_id,
        idempotency_key=_key(idempotency_key),
        **payload.model_dump(),
    )
    result = await _guard(service.generate(session, identity, request, runtime, settings))
    response.headers["Cache-Control"] = "no-store"
    return result
