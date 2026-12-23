# ruff: noqa: S608 - SQL fragments are constant column lists or allow-listed identifiers
"""Experiment management: CRUD, lifecycle, results and the beat evaluation.

Every operation authorizes through workspace membership (default deny), runs inside a tenant
transaction (forced RLS) and audits mutations in the same transaction. Mutations carry an
Idempotency-Key: creates are unique per (tenant, key); lifecycle calls remember the last key.
Nothing here changes any other module: concluding an experiment only records a decision.
"""

import json
import logging
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.entitlements import IdempotencyConflictError
from app.core.pagination import Page, decode_time_id, make_page
from app.core.tenancy import RUNTIME_DATABASE_ROLE, tenant_transaction
from app.experiments import measure, rules

logger = logging.getLogger("aura.experiments")
COLUMNS = (
    "id, tenant_id, workspace_id, product_id, name, hypothesis, metric, goal_name, alpha, "
    "min_sample, stop_rule, starts_at, ends_at, status, origin, started_at, ready_at, "
    "ready_reason, stopped_at, concluded_at, result_snapshot, conclusion_decision, "
    "conclusion_variant_id, conclusion_note, concluded_by, version, created_by, created_at, "
    "updated_at, last_mutation_key, idempotency_key"
)
VARIANT_COLUMNS = "id, experiment_id, name, is_control, artifact_kind, artifact_id, position"
SWEEP_LIMIT = 500
UPDATABLE = {
    "name",
    "hypothesis",
    "metric",
    "goal_name",
    "alpha",
    "min_sample",
    "stop_rule",
    "starts_at",
    "ends_at",
    "product_id",
}


class ExperimentError(Exception):
    def __init__(self, code: str, status_code: int = 404) -> None:
        self.code = code
        self.status_code = status_code
        super().__init__(code)


def validate_definition(fields: dict[str, Any], variants: list[dict[str, Any]]) -> None:
    """Static rules shared by create, update and start (no database access)."""
    metric = rules.METRICS.get(fields["metric"])
    if metric is None:
        raise ExperimentError("unsupported_metric", 422)
    if metric.requires_goal and not fields.get("goal_name"):
        raise ExperimentError("goal_name_required", 422)
    if fields["stop_rule"] not in rules.STOP_RULES:
        raise ExperimentError("invalid_stop_rule", 422)
    if fields["min_sample"] < rules.MIN_SAMPLE_FLOOR:
        raise ExperimentError("min_sample_too_small", 422)
    if not 0 < fields["alpha"] <= 0.2:
        raise ExperimentError("invalid_alpha", 422)
    if fields["ends_at"] <= fields["starts_at"]:
        raise ExperimentError("invalid_window", 422)
    if fields["ends_at"] - fields["starts_at"] > timedelta(days=rules.MAX_WINDOW_DAYS):
        raise ExperimentError("window_too_long", 422)
    if not rules.MIN_VARIANTS <= len(variants) <= rules.MAX_VARIANTS:
        raise ExperimentError("variant_count_invalid", 422)
    if sum(1 for v in variants if v["is_control"]) != 1:
        raise ExperimentError("exactly_one_control_required", 422)
    if len({v["name"].strip().lower() for v in variants}) != len(variants):
        raise ExperimentError("variant_names_must_differ", 422)
    if len({(v["artifact_kind"], v["artifact_id"]) for v in variants}) != len(variants):
        raise ExperimentError("variant_artifacts_must_differ", 422)
    for variant in variants:
        if variant["artifact_kind"] not in metric.artifact_kinds:
            raise ExperimentError("artifact_kind_not_supported_by_metric", 422)


async def _authorize(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    permission: Permission,
):
    return await authorize_membership(session, identity, tenant_id, workspace_id, permission)


async def _require_scope(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID | None,
    variants: list[dict[str, Any]],
) -> None:
    if product_id is not None:
        found = (
            await session.execute(
                text(
                    "SELECT 1 FROM products WHERE id = :p AND tenant_id = :t AND workspace_id = :w"
                ),
                {"p": product_id, "t": tenant_id, "w": workspace_id},
            )
        ).first()
        if found is None:
            raise ExperimentError("product_not_found", 404)
    for variant in variants:
        if not await measure.artifact_exists(
            session, tenant_id, workspace_id, variant["artifact_kind"], variant["artifact_id"]
        ):
            raise ExperimentError("artifact_not_found", 404)


async def _variants(session: AsyncSession, tenant_id: UUID, experiment_id: UUID) -> list[Any]:
    rows = await session.execute(
        text(
            f"SELECT {VARIANT_COLUMNS} FROM experiment_variants "  # noqa: S608
            "WHERE tenant_id = :t AND experiment_id = :e ORDER BY position"
        ),
        {"t": tenant_id, "e": experiment_id},
    )
    return list(rows)


def _view(row: Any, variants: list[Any], labels: dict[UUID, str | None]) -> dict[str, Any]:
    data = {
        name: getattr(row, name)
        for name in (
            "id tenant_id workspace_id product_id name hypothesis metric goal_name alpha "
            "min_sample stop_rule starts_at ends_at status origin started_at ready_at "
            "ready_reason stopped_at concluded_at conclusion_decision conclusion_variant_id "
            "conclusion_note concluded_by version created_by created_at updated_at"
        ).split()
    }
    data["variants"] = [
        {
            "id": v.id,
            "name": v.name,
            "is_control": v.is_control,
            "artifact_kind": v.artifact_kind,
            "artifact_id": v.artifact_id,
            "artifact_label": labels.get(v.artifact_id),
            "position": v.position,
        }
        for v in variants
    ]
    return data


async def _full(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, row: Any
) -> dict[str, Any]:
    variants = await _variants(session, tenant_id, row.id)
    labels = await measure.artifact_labels(session, tenant_id, workspace_id, variants)
    return _view(row, variants, labels)


async def _row(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    *,
    lock: bool = False,
) -> Any:
    row = (
        await session.execute(
            text(
                f"SELECT {COLUMNS} FROM experiments WHERE id = :id AND tenant_id = :t "  # noqa: S608
                f"AND workspace_id = :w{' FOR UPDATE' if lock else ''}"
            ),
            {"id": experiment_id, "t": tenant_id, "w": workspace_id},
        )
    ).first()
    if row is None:
        raise ExperimentError("experiment_not_found", 404)
    return row


async def _insert_variants(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    variants: list[dict[str, Any]],
) -> None:
    for position, variant in enumerate(variants):
        await session.execute(
            text(
                "INSERT INTO experiment_variants (id, tenant_id, workspace_id, experiment_id, "
                "name, is_control, artifact_kind, artifact_id, position) VALUES (:id, :t, :w, "
                ":e, :name, :control, :kind, :artifact, :position)"
            ),
            {
                "id": uuid4(),
                "t": tenant_id,
                "w": workspace_id,
                "e": experiment_id,
                "name": variant["name"].strip(),
                "control": variant["is_control"],
                "kind": variant["artifact_kind"],
                "artifact": variant["artifact_id"],
                "position": position,
            },
        )


async def _audit(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    actor: UUID,
    action: str,
    experiment_id: UUID,
    idempotency_key: str,
) -> None:
    await write_audit_event(
        session,
        tenant_id=tenant_id,
        workspace_id=workspace_id,
        actor_user_id=actor,
        action=action,
        resource_type="experiment",
        resource_id=experiment_id,
        idempotency_key=idempotency_key,
    )


def _same_definition(existing: dict[str, Any], fields: dict[str, Any], variants: list[Any]) -> bool:
    keys = ("name", "hypothesis", "metric", "goal_name", "product_id", "min_sample", "stop_rule")
    if any(existing[k] != fields[k] for k in keys):
        return False
    pairs = {(v["artifact_kind"], v["artifact_id"]) for v in existing["variants"]}
    return pairs == {(v["artifact_kind"], v["artifact_id"]) for v in variants}


async def get_scope_access(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID, workspace_id: UUID
) -> None:
    """Read authorization only (used by the static metric catalog)."""
    await _authorize(session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ)


# --- CRUD -------------------------------------------------------------------------------------


async def create_experiment(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    fields: dict[str, Any],
    variants: list[dict[str, Any]],
    idempotency_key: str,
    origin: str = "human",
) -> tuple[dict[str, Any], bool]:
    context = await _authorize(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    validate_definition(fields, variants)
    async with tenant_transaction(session, tenant_id, workspace_id):
        existing = (
            await session.execute(
                text(
                    f"SELECT {COLUMNS} FROM experiments "  # noqa: S608
                    "WHERE tenant_id = :t AND idempotency_key = :k"
                ),
                {"t": tenant_id, "k": idempotency_key},
            )
        ).first()
        if existing is not None:
            view = await _full(session, tenant_id, workspace_id, existing)
            if existing.workspace_id != workspace_id or not _same_definition(
                view, fields, variants
            ):
                raise IdempotencyConflictError
            return view, True
        await _require_scope(session, tenant_id, workspace_id, fields.get("product_id"), variants)
        experiment_id = uuid4()
        try:
            async with session.begin_nested():
                await session.execute(
                    text(
                        "INSERT INTO experiments (id, tenant_id, workspace_id, product_id, name, "
                        "hypothesis, metric, goal_name, alpha, min_sample, stop_rule, starts_at, "
                        "ends_at, origin, idempotency_key, created_by) VALUES (:id, :t, :w, :p, "
                        ":name, :hypothesis, :metric, :goal, :alpha, :min_sample, :stop_rule, "
                        ":starts_at, :ends_at, :origin, :ik, :u)"
                    ),
                    {
                        "id": experiment_id,
                        "t": tenant_id,
                        "w": workspace_id,
                        "p": fields.get("product_id"),
                        "name": fields["name"],
                        "hypothesis": fields["hypothesis"],
                        "metric": fields["metric"],
                        "goal": fields.get("goal_name"),
                        "alpha": fields["alpha"],
                        "min_sample": fields["min_sample"],
                        "stop_rule": fields["stop_rule"],
                        "starts_at": fields["starts_at"],
                        "ends_at": fields["ends_at"],
                        "origin": origin,
                        "ik": idempotency_key,
                        "u": context.user_id,
                    },
                )
                await _insert_variants(session, tenant_id, workspace_id, experiment_id, variants)
        except IntegrityError as exc:
            raise IdempotencyConflictError from exc
        await _audit(
            session,
            tenant_id,
            workspace_id,
            context.user_id,
            "experiment.create",
            experiment_id,
            idempotency_key,
        )
        row = await _row(session, tenant_id, workspace_id, experiment_id)
        return await _full(session, tenant_id, workspace_id, row), False


async def list_experiments(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    status: str | None = None,
    product_id: UUID | None = None,
    limit: int = 100,
    cursor: str | None = None,
) -> Page:
    await _authorize(session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ)
    after = decode_time_id(cursor)
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    f"SELECT {COLUMNS} FROM experiments WHERE tenant_id = :t "  # noqa: S608
                    "AND workspace_id = :w AND (CAST(:status AS text) IS NULL OR status = :status) "
                    "AND (CAST(:p AS uuid) IS NULL OR product_id = :p) "
                    "AND (CAST(:ca AS timestamptz) IS NULL "
                    "OR (created_at, id) < (CAST(:ca AS timestamptz), CAST(:ci AS uuid))) "
                    "ORDER BY created_at DESC, id DESC LIMIT :n"
                ),
                {
                    "t": tenant_id,
                    "w": workspace_id,
                    "status": status,
                    "p": product_id,
                    "ca": after[0] if after else None,
                    "ci": after[1] if after else None,
                    "n": limit + 1,
                },
            )
        ).all()
        shown = rows[:limit]
        views = [await _full(session, tenant_id, workspace_id, row) for row in shown]
        return make_page(
            rows, limit, views, lambda r: (r.created_at, r.id)
        )  # fmt: skip


async def get_experiment(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
) -> dict[str, Any]:
    await _authorize(session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ)
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = await _row(session, tenant_id, workspace_id, experiment_id)
        return await _full(session, tenant_id, workspace_id, row)


async def update_experiment(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    *,
    version: int,
    changes: dict[str, Any],
    variants: list[dict[str, Any]] | None,
    idempotency_key: str,
) -> tuple[dict[str, Any], bool]:
    """Edit a draft. A started experiment is frozen so its result cannot be tuned afterwards."""
    context = await _authorize(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = await _row(session, tenant_id, workspace_id, experiment_id, lock=True)
        if row.last_mutation_key == idempotency_key:
            return await _full(session, tenant_id, workspace_id, row), True
        if row.version != version:
            raise ExperimentError("version_conflict", 409)
        if row.status != "draft":
            raise ExperimentError("experiment_not_editable", 409)
        current = await _variants(session, tenant_id, experiment_id)
        merged = {name: changes.get(name, getattr(row, name)) for name in UPDATABLE}
        merged["alpha"] = float(merged["alpha"])
        merged_variants = variants
        if merged_variants is None:
            merged_variants = [
                {
                    "name": v.name,
                    "is_control": v.is_control,
                    "artifact_kind": v.artifact_kind,
                    "artifact_id": v.artifact_id,
                }
                for v in current
            ]
        validate_definition(merged, merged_variants)
        await _require_scope(
            session, tenant_id, workspace_id, merged["product_id"], merged_variants
        )
        assignments = ["version = version + 1", "updated_at = now()", "last_mutation_key = :k"]
        params: dict[str, Any] = {"id": experiment_id, "t": tenant_id, "k": idempotency_key}
        for column in changes:
            if column in UPDATABLE:
                assignments.append(f"{column} = :{column}")
                params[column] = changes[column]
        await session.execute(
            text(  # noqa: S608 - column names come from the UPDATABLE allow-list
                f"UPDATE experiments SET {', '.join(assignments)} WHERE id = :id AND tenant_id = :t"
            ),
            params,
        )
        if variants is not None:
            await session.execute(
                text("DELETE FROM experiment_variants WHERE tenant_id = :t AND experiment_id = :e"),
                {"t": tenant_id, "e": experiment_id},
            )
            await _insert_variants(session, tenant_id, workspace_id, experiment_id, variants)
        await _audit(
            session,
            tenant_id,
            workspace_id,
            context.user_id,
            "experiment.update",
            experiment_id,
            idempotency_key,
        )
        updated = await _row(session, tenant_id, workspace_id, experiment_id)
        return await _full(session, tenant_id, workspace_id, updated), False


async def delete_experiment(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    *,
    idempotency_key: str,
) -> bool:
    """Only drafts are deleted; started experiments are evidence and stay until the tenant goes."""
    context = await _authorize(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    "SELECT status FROM experiments WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w FOR UPDATE"
                ),
                {"id": experiment_id, "t": tenant_id, "w": workspace_id},
            )
        ).first()
        if row is None:
            return False
        if row.status != "draft":
            raise ExperimentError("experiment_not_deletable", 409)
        await session.execute(
            text("DELETE FROM experiments WHERE id = :id AND tenant_id = :t"),
            {"id": experiment_id, "t": tenant_id},
        )
        await _audit(
            session,
            tenant_id,
            workspace_id,
            context.user_id,
            "experiment.delete",
            experiment_id,
            idempotency_key,
        )
        return True


# --- results ----------------------------------------------------------------------------------


def _window(row: Any, now: datetime) -> tuple[datetime, datetime]:
    start = row.starts_at
    end = min(now, row.ends_at)
    for stamp in (row.ready_at, row.stopped_at):
        if stamp is not None:
            end = min(end, stamp)
    return start, end


async def compute_results(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    row: Any,
    now: datetime,
) -> dict[str, Any]:
    """Live evaluation from recorded events. Caller holds an open tenant transaction."""
    variants = await _variants(session, tenant_id, row.id)
    window = _window(row, now)
    arms = await measure.load_arms(
        session,
        tenant_id,
        workspace_id,
        metric_key=row.metric,
        goal_name=row.goal_name,
        variants=variants,
        window_start=window[0],
        window_end=window[1],
    )
    return rules.evaluate(
        rules.METRICS[row.metric],
        arms,
        alpha=float(row.alpha),
        min_sample=row.min_sample,
        stop_rule=row.stop_rule,
        ends_at=row.ends_at,
        now=now,
        manually_stopped=row.status in ("stopped", "concluded") and row.ready_at is None,
        window=window,
    )


def _json(value: dict[str, Any]) -> str:
    return json.dumps(value, default=str)


async def get_results(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
) -> dict[str, Any]:
    await _authorize(session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ)
    now = datetime.now(UTC)
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = await _row(session, tenant_id, workspace_id, experiment_id)
        if row.status == "draft":
            return {"experiment_id": row.id, "status": row.status, "frozen": False, "result": None}
        if row.result_snapshot is not None:
            return {
                "experiment_id": row.id,
                "status": row.status,
                "frozen": True,
                "result": row.result_snapshot,
            }
        result = await compute_results(session, tenant_id, workspace_id, row, now)
        return {
            "experiment_id": row.id,
            "status": row.status,
            "frozen": False,
            "result": json.loads(_json(result)),
        }


# --- lifecycle --------------------------------------------------------------------------------


async def start_experiment(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    *,
    idempotency_key: str,
) -> tuple[dict[str, Any], bool]:
    context = await _authorize(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    now = datetime.now(UTC)
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = await _row(session, tenant_id, workspace_id, experiment_id, lock=True)
        if row.last_mutation_key == idempotency_key:
            return await _full(session, tenant_id, workspace_id, row), True
        if not rules.can_transition(row.status, "running"):
            raise ExperimentError("invalid_transition", 409)
        if row.ends_at <= now:
            raise ExperimentError("window_elapsed", 409)
        variants = await _variants(session, tenant_id, row.id)
        definition = [
            {
                "name": v.name,
                "is_control": v.is_control,
                "artifact_kind": v.artifact_kind,
                "artifact_id": v.artifact_id,
            }
            for v in variants
        ]
        validate_definition(
            {
                "metric": row.metric,
                "goal_name": row.goal_name,
                "alpha": float(row.alpha),
                "min_sample": row.min_sample,
                "stop_rule": row.stop_rule,
                "starts_at": row.starts_at,
                "ends_at": row.ends_at,
            },
            definition,
        )
        await _require_scope(session, tenant_id, workspace_id, row.product_id, definition)
        running = (
            await session.execute(
                text(
                    "SELECT count(*) FROM experiments WHERE tenant_id = :t AND workspace_id = :w "
                    "AND status = 'running'"
                ),
                {"t": tenant_id, "w": workspace_id},
            )
        ).scalar_one()
        if running >= rules.MAX_RUNNING_PER_WORKSPACE:
            raise ExperimentError("too_many_running_experiments", 409)
        await session.execute(
            text(
                "UPDATE experiments SET status = 'running', started_at = :now, "
                "version = version + 1, updated_at = now(), last_mutation_key = :k "
                "WHERE id = :id AND tenant_id = :t"
            ),
            {"now": now, "k": idempotency_key, "id": experiment_id, "t": tenant_id},
        )
        await _audit(
            session,
            tenant_id,
            workspace_id,
            context.user_id,
            "experiment.start",
            experiment_id,
            idempotency_key,
        )
        updated = await _row(session, tenant_id, workspace_id, experiment_id)
        return await _full(session, tenant_id, workspace_id, updated), False


async def stop_experiment(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    *,
    idempotency_key: str,
) -> tuple[dict[str, Any], bool]:
    """End measurement now. A stop before the stopping condition never yields a winner."""
    context = await _authorize(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    now = datetime.now(UTC)
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = await _row(session, tenant_id, workspace_id, experiment_id, lock=True)
        if row.last_mutation_key == idempotency_key:
            return await _full(session, tenant_id, workspace_id, row), True
        if not rules.can_transition(row.status, "stopped"):
            raise ExperimentError("invalid_transition", 409)
        snapshot = row.result_snapshot
        if snapshot is None:
            result = await compute_results(
                session, tenant_id, workspace_id, _Stopped(row, now), now
            )
            snapshot = json.loads(_json(result))
        await session.execute(
            text(
                "UPDATE experiments SET status = 'stopped', stopped_at = :now, "
                "result_snapshot = CAST(:snap AS jsonb), version = version + 1, "
                "updated_at = now(), last_mutation_key = :k WHERE id = :id AND tenant_id = :t"
            ),
            {
                "now": now,
                "snap": json.dumps(snapshot),
                "k": idempotency_key,
                "id": experiment_id,
                "t": tenant_id,
            },
        )
        await _audit(
            session,
            tenant_id,
            workspace_id,
            context.user_id,
            "experiment.stop",
            experiment_id,
            idempotency_key,
        )
        updated = await _row(session, tenant_id, workspace_id, experiment_id)
        return await _full(session, tenant_id, workspace_id, updated), False


class _Stopped:
    """Row view for a stop in progress: same columns, but stopped now (window ends now)."""

    def __init__(self, row: Any, now: datetime) -> None:
        self._row = row
        self.status = "stopped"
        self.stopped_at = now

    def __getattr__(self, name: str) -> Any:
        return getattr(self._row, name)


async def conclude_experiment(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    *,
    decision: str,
    note: str,
    idempotency_key: str,
) -> tuple[dict[str, Any], bool]:
    """Record the documented result. Adopting a winner requires a significant winner verdict.

    Concluding never applies a change anywhere: the decision and note are the record.
    """
    context = await _authorize(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    now = datetime.now(UTC)
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = await _row(session, tenant_id, workspace_id, experiment_id, lock=True)
        if row.last_mutation_key == idempotency_key:
            return await _full(session, tenant_id, workspace_id, row), True
        if not rules.can_transition(row.status, "concluded"):
            raise ExperimentError("invalid_transition", 409)
        snapshot = row.result_snapshot or {}
        verdict = snapshot.get("verdict")
        winner = snapshot.get("winner_variant_id")
        if decision == "adopt_winner" and (verdict != "winner" or winner is None):
            raise ExperimentError("no_significant_winner", 409)
        await session.execute(
            text(
                "UPDATE experiments SET status = 'concluded', concluded_at = :now, "
                "stopped_at = coalesce(stopped_at, :now), concluded_by = :u, "
                "conclusion_decision = :decision, conclusion_variant_id = :winner, "
                "conclusion_note = :note, version = version + 1, updated_at = now(), "
                "last_mutation_key = :k WHERE id = :id AND tenant_id = :t"
            ),
            {
                "now": now,
                "u": context.user_id,
                "decision": decision,
                "winner": UUID(winner) if decision == "adopt_winner" and winner else None,
                "note": note,
                "k": idempotency_key,
                "id": experiment_id,
                "t": tenant_id,
            },
        )
        await _audit(
            session,
            tenant_id,
            workspace_id,
            context.user_id,
            "experiment.conclude",
            experiment_id,
            idempotency_key,
        )
        updated = await _row(session, tenant_id, workspace_id, experiment_id)
        return await _full(session, tenant_id, workspace_id, updated), False


# --- beat -------------------------------------------------------------------------------------


async def evaluate_experiment(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    experiment_id: UUID,
    *,
    now: datetime | None = None,
) -> str:
    """Mark one running experiment ``ready_to_conclude`` when its stopping condition is met.

    Freezes the result at that moment (so later events cannot change the decision) and never
    applies any change. Returns the resulting status. Idempotent: a second call is a no-op.
    """
    now = now or datetime.now(UTC)
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    f"SELECT {COLUMNS} FROM experiments WHERE id = :id AND tenant_id = :t "  # noqa: S608
                    "AND workspace_id = :w FOR UPDATE"
                ),
                {"id": experiment_id, "t": tenant_id, "w": workspace_id},
            )
        ).first()
        if row is None or row.status != "running" or row.starts_at > now:
            return row.status if row is not None else "missing"
        result = await compute_results(session, tenant_id, workspace_id, row, now)
        if not result["stop_condition"]["met"]:
            return "running"
        await session.execute(
            text(
                "UPDATE experiments SET status = 'ready_to_conclude', ready_at = :now, "
                "ready_reason = :reason, result_snapshot = CAST(:snap AS jsonb), "
                "version = version + 1, updated_at = now() "
                "WHERE id = :id AND tenant_id = :t AND status = 'running'"
            ),
            {
                "now": now,
                "reason": result["stop_condition"]["reason"],
                "snap": _json(result),
                "id": experiment_id,
                "t": tenant_id,
            },
        )
        await _audit(
            session,
            tenant_id,
            workspace_id,
            row.created_by,
            "experiment.ready_to_conclude",
            experiment_id,
            f"experiment-ready:{experiment_id}",
        )
        return "ready_to_conclude"


async def sweep_experiments(
    session_factory: async_sessionmaker[AsyncSession], *, now: datetime | None = None
) -> int:
    """Beat entry point: evaluate every running experiment; returns how many became ready."""
    async with session_factory() as session, session.begin():
        await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
        due = (
            await session.execute(
                text("SELECT experiment_id, tenant_id, workspace_id FROM due_experiments(:limit)"),
                {"limit": SWEEP_LIMIT},
            )
        ).all()
    ready = 0
    for item in due:
        try:
            async with session_factory() as session:
                status = await evaluate_experiment(
                    session, item.tenant_id, item.workspace_id, item.experiment_id, now=now
                )
            ready += status == "ready_to_conclude"
        except Exception as exc:  # one broken experiment must not stop the sweep
            logger.warning("experiment evaluation failed", extra={"error": type(exc).__name__})
    return ready
