"""Marketing experiments API: definition, lifecycle and honest results."""

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import IdempotencyKey, Identity
from app.core.database import get_database_session
from app.core.pagination import InvalidCursorError, set_next_cursor
from app.experiments import rules, service

router = APIRouter(
    prefix="/tenants/{tenant_id}/workspaces/{workspace_id}/experiments", tags=["experiments"]
)
Session = Annotated[AsyncSession, Depends(get_database_session)]
MetricKey = Literal["link_clicks", "landing_conversion_rate", "email_click_rate", "email_open_rate"]
ArtifactKind = Literal["tracked_link", "publication", "content_asset", "email_campaign"]
StatusName = Literal["draft", "running", "ready_to_conclude", "stopped", "concluded"]


@contextmanager
def _errors() -> Iterator[None]:
    try:
        yield
    except service.ExperimentError as exc:
        raise HTTPException(exc.status_code, detail={"code": exc.code}) from exc
    except InvalidCursorError as exc:
        raise HTTPException(422, detail={"code": "invalid_cursor"}) from exc


class VariantInput(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    name: str = Field(min_length=1, max_length=80)
    is_control: bool = False
    artifact_kind: ArtifactKind
    artifact_id: UUID


class ExperimentFields(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    name: str = Field(min_length=1, max_length=160)
    hypothesis: str = Field(min_length=10, max_length=2000)
    product_id: UUID | None = None
    metric: MetricKey
    goal_name: str | None = Field(default=None, min_length=1, max_length=64)
    alpha: float = Field(default=0.05, gt=0, le=0.2)
    min_sample: int = Field(ge=rules.MIN_SAMPLE_FLOOR, le=10_000_000)
    stop_rule: Literal["end_date", "min_sample"] = "end_date"
    starts_at: datetime
    ends_at: datetime

    @field_validator("starts_at", "ends_at")
    @classmethod
    def aware(cls, value: datetime) -> datetime:
        if value.tzinfo is None:
            raise ValueError("timestamps must include a timezone")
        return value


class ExperimentCreate(ExperimentFields):
    variants: list[VariantInput] = Field(
        min_length=rules.MIN_VARIANTS, max_length=rules.MAX_VARIANTS
    )


class ExperimentUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    version: int = Field(ge=1)
    name: str | None = Field(default=None, min_length=1, max_length=160)
    hypothesis: str | None = Field(default=None, min_length=10, max_length=2000)
    product_id: UUID | None = None
    metric: MetricKey | None = None
    goal_name: str | None = Field(default=None, min_length=1, max_length=64)
    alpha: float | None = Field(default=None, gt=0, le=0.2)
    min_sample: int | None = Field(default=None, ge=rules.MIN_SAMPLE_FLOOR, le=10_000_000)
    stop_rule: Literal["end_date", "min_sample"] | None = None
    starts_at: datetime | None = None
    ends_at: datetime | None = None
    variants: list[VariantInput] | None = Field(
        default=None, min_length=rules.MIN_VARIANTS, max_length=rules.MAX_VARIANTS
    )

    @model_validator(mode="after")
    def require_a_change(self) -> ExperimentUpdate:
        changed = self.model_fields_set - {"version"}
        if not changed:
            raise ValueError("at least one field is required")
        for name in (
            "name",
            "hypothesis",
            "metric",
            "alpha",
            "min_sample",
            "stop_rule",
            "starts_at",
            "ends_at",
            "variants",
        ):
            if name in changed and getattr(self, name) is None:
                raise ValueError(f"{name} cannot be null")
        for name in ("starts_at", "ends_at"):
            value = getattr(self, name)
            if value is not None and value.tzinfo is None:
                raise ValueError("timestamps must include a timezone")
        return self


class VariantView(BaseModel):
    id: UUID
    name: str
    is_control: bool
    artifact_kind: ArtifactKind
    artifact_id: UUID
    artifact_label: str | None
    position: int


class ExperimentView(BaseModel):
    id: UUID
    tenant_id: UUID
    workspace_id: UUID
    product_id: UUID | None
    name: str
    hypothesis: str
    metric: MetricKey
    goal_name: str | None
    alpha: float
    min_sample: int
    stop_rule: Literal["end_date", "min_sample"]
    starts_at: datetime
    ends_at: datetime
    status: StatusName
    origin: Literal["human", "agent"]
    started_at: datetime | None
    ready_at: datetime | None
    ready_reason: str | None
    stopped_at: datetime | None
    concluded_at: datetime | None
    conclusion_decision: Literal["adopt_winner", "keep_control", "inconclusive"] | None
    conclusion_variant_id: UUID | None
    conclusion_note: str | None
    concluded_by: UUID | None
    version: int
    created_by: UUID
    created_at: datetime
    updated_at: datetime
    variants: list[VariantView]


class MetricInfo(BaseModel):
    key: MetricKey
    label: str
    kind: Literal["proportion", "count"]
    artifact_kinds: list[ArtifactKind]
    requires_goal: bool
    description: str
    caveats: list[str]


class ResultsView(BaseModel):
    experiment_id: UUID
    status: StatusName
    frozen: bool
    result: dict[str, Any] | None


class ConcludeBody(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    decision: Literal["adopt_winner", "keep_control", "inconclusive"]
    note: str = Field(min_length=10, max_length=4000)


def _fields(payload: ExperimentFields | ExperimentCreate) -> dict[str, Any]:
    return payload.model_dump(exclude={"variants"})


@router.get("/metrics", response_model=list[MetricInfo])
async def supported_metrics(
    tenant_id: UUID, workspace_id: UUID, identity: Identity, session: Session
) -> list[dict[str, Any]]:
    with _errors():
        await service.get_scope_access(session, identity, tenant_id, workspace_id)
    return rules.metric_catalog()


@router.post("", response_model=ExperimentView, status_code=status.HTTP_201_CREATED)
async def create_experiment(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: ExperimentCreate,
    response: Response,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> dict[str, Any]:
    with _errors():
        view, replay = await service.create_experiment(
            session,
            identity,
            tenant_id,
            workspace_id,
            fields=_fields(payload),
            variants=[v.model_dump() for v in payload.variants],
            idempotency_key=idempotency_key,
        )
    if replay:
        response.status_code = status.HTTP_200_OK
    return view


@router.get("", response_model=list[ExperimentView])
async def list_experiments(
    tenant_id: UUID,
    workspace_id: UUID,
    response: Response,
    identity: Identity,
    session: Session,
    status_filter: Annotated[StatusName | None, Query(alias="status")] = None,
    product_id: UUID | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 100,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
) -> list[dict[str, Any]]:
    with _errors():
        page = await service.list_experiments(
            session,
            identity,
            tenant_id,
            workspace_id,
            status=status_filter,
            product_id=product_id,
            limit=limit,
            cursor=cursor,
        )
    set_next_cursor(response, page)
    return page


@router.get("/{experiment_id}", response_model=ExperimentView)
async def get_experiment(
    tenant_id: UUID, workspace_id: UUID, experiment_id: UUID, identity: Identity, session: Session
) -> dict[str, Any]:
    with _errors():
        return await service.get_experiment(
            session, identity, tenant_id, workspace_id, experiment_id
        )


@router.patch("/{experiment_id}", response_model=ExperimentView)
async def update_experiment(
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    payload: ExperimentUpdate,
    response: Response,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> dict[str, Any]:
    changes = payload.model_dump(exclude={"version", "variants"}, exclude_unset=True)
    variants = [v.model_dump() for v in payload.variants] if payload.variants is not None else None
    with _errors():
        view, replay = await service.update_experiment(
            session,
            identity,
            tenant_id,
            workspace_id,
            experiment_id,
            version=payload.version,
            changes=changes,
            variants=variants,
            idempotency_key=idempotency_key,
        )
    if replay:
        response.status_code = status.HTTP_200_OK
    return view


@router.delete("/{experiment_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_experiment(
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> Response:
    with _errors():
        deleted = await service.delete_experiment(
            session,
            identity,
            tenant_id,
            workspace_id,
            experiment_id,
            idempotency_key=idempotency_key,
        )
    if not deleted:
        raise HTTPException(404, detail={"code": "experiment_not_found"})
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{experiment_id}/start", response_model=ExperimentView)
async def start_experiment(
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> dict[str, Any]:
    with _errors():
        view, _ = await service.start_experiment(
            session,
            identity,
            tenant_id,
            workspace_id,
            experiment_id,
            idempotency_key=idempotency_key,
        )
    return view


@router.post("/{experiment_id}/stop", response_model=ExperimentView)
async def stop_experiment(
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> dict[str, Any]:
    with _errors():
        view, _ = await service.stop_experiment(
            session,
            identity,
            tenant_id,
            workspace_id,
            experiment_id,
            idempotency_key=idempotency_key,
        )
    return view


@router.post("/{experiment_id}/conclude", response_model=ExperimentView)
async def conclude_experiment(
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    payload: ConcludeBody,
    identity: Identity,
    session: Session,
    idempotency_key: IdempotencyKey,
) -> dict[str, Any]:
    with _errors():
        view, _ = await service.conclude_experiment(
            session,
            identity,
            tenant_id,
            workspace_id,
            experiment_id,
            decision=payload.decision,
            note=payload.note,
            idempotency_key=idempotency_key,
        )
    return view


@router.get("/{experiment_id}/results", response_model=ResultsView)
async def experiment_results(
    tenant_id: UUID, workspace_id: UUID, experiment_id: UUID, identity: Identity, session: Session
) -> dict[str, Any]:
    with _errors():
        return await service.get_results(session, identity, tenant_id, workspace_id, experiment_id)
