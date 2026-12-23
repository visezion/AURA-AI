import json
from typing import Annotated, Literal
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

import app.agents.jobs  # noqa: F401 - registers the agent.run handler
from app.agents.profiles import PROFILES
from app.api.deps import IdempotencyKey, Identity
from app.content import service
from app.content.qa import body_hash, canonical_body
from app.content.writer import valid_channel_format
from app.core.audit import write_audit_event
from app.core.authorization import AuthorizationDeniedError, Permission, authorize_membership
from app.core.database import get_database_session
from app.core.entitlements import IdempotencyConflictError
from app.core.jobs import InvalidJobError, enqueue_job
from app.core.product_lifecycle import decode_cursor, encode_cursor
from app.core.tenancy import tenant_transaction

router = APIRouter(prefix="/tenants/{tenant_id}/workspaces/{workspace_id}", tags=["content"])
SessionDep = Annotated[AsyncSession, Depends(get_database_session)]

Channel = Literal["mastodon", "bluesky", "blog", "email", "generic"]
ContentFormat = Literal["post", "thread", "article", "newsletter"]


class GenerateBody(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    channel: Channel
    format: ContentFormat
    goal: str = Field(min_length=1, max_length=500)
    brief: str | None = Field(default=None, max_length=4000)
    count: int = Field(default=1, ge=1, le=5)


class ExternalDraftBody(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    channel: Channel
    format: ContentFormat
    body: str = Field(min_length=1, max_length=service.MAX_BODY_CHARS)
    title: str | None = Field(default=None, max_length=200)


class VersionBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: int = Field(ge=1)


class EditBody(VersionBody):
    body: str = Field(min_length=1, max_length=service.MAX_BODY_CHARS)
    title: str | None = Field(default=None, max_length=200)


class ApproveBody(VersionBody):
    note: str | None = Field(default=None, max_length=2000)


class RejectBody(VersionBody):
    reason: str = Field(min_length=1, max_length=2000)


class SettingsBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    allow_self_approval: bool
    expected_version: int = Field(ge=0)


async def _guard(awaitable):
    try:
        return await awaitable
    except AuthorizationDeniedError as exc:
        raise HTTPException(403, detail={"code": "access_denied"}) from exc
    except service.ContentError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from exc
    except IdempotencyConflictError as exc:
        raise HTTPException(409, detail={"code": "idempotency_conflict"}) from exc


async def _generate(
    session: AsyncSession,
    identity,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    body: GenerateBody,
    key: str,
) -> UUID:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    if not valid_channel_format(body.channel, body.format):
        raise service.ContentError("invalid_channel_format", 422)
    profile = PROFILES["content.writer"]
    run_input = {"product_id": str(product_id), **body.model_dump()}
    run_key = f"content-generate:{key}"
    async with tenant_transaction(session, tenant_id, workspace_id):
        product = (
            await session.execute(
                text(
                    "SELECT 1 FROM products WHERE id = :p AND tenant_id = :t "
                    "AND workspace_id = :w AND status = 'active'"
                ),
                {"p": product_id, "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
        if product is None:
            raise service.ContentError("product_not_found", 404)
        run_id = uuid4()
        created = (
            await session.execute(
                text(
                    "INSERT INTO agent_runs (id, tenant_id, workspace_id, agent_key, "
                    "profile_version, product_id, input, requested_by_user_id, requester_issuer, "
                    "requester_subject, idempotency_key) VALUES (:id, :t, :w, :a, :pv, :p, "
                    "CAST(:i AS jsonb), :u, :iss, :sub, :k) "
                    "ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING id"
                ),
                {
                    "id": run_id,
                    "t": tenant_id,
                    "w": workspace_id,
                    "a": profile.key,
                    "pv": profile.version,
                    "p": product_id,
                    "i": json.dumps(run_input),
                    "u": auth.user_id,
                    "iss": identity.issuer,
                    "sub": identity.subject,
                    "k": run_key,
                },
            )  # fmt: skip
        ).one_or_none()
        if created is None:
            existing = (
                await session.execute(
                    text(
                        "SELECT id, input, workspace_id FROM agent_runs "
                        "WHERE tenant_id = :t AND idempotency_key = :k"
                    ),
                    {"t": tenant_id, "k": run_key},
                )
            ).one()
            stored = (
                existing.input if isinstance(existing.input, dict) else json.loads(existing.input)
            )
            if existing.workspace_id != workspace_id or stored != run_input:
                raise IdempotencyConflictError
            run_id = existing.id
        else:
            await write_audit_event(
                session,
                tenant_id=tenant_id,
                workspace_id=workspace_id,
                actor_user_id=auth.user_id,
                action="agent.run.requested",
                resource_type="agent_run",
                resource_id=run_id,
                idempotency_key=run_key,
            )
    try:
        await enqueue_job(
            session, tenant_id, workspace_id, "agent.run", {"run_id": str(run_id)},
            f"agent-run:{run_id}", max_attempts=1,
        )  # fmt: skip
    except InvalidJobError as exc:
        raise service.ContentError("job_invalid", 500) from exc
    return run_id


@router.post("/products/{product_id}/content/generate", status_code=202)
async def generate_content(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    payload: GenerateBody,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict[str, UUID]:
    run_id = await _guard(
        _generate(session, identity, tenant_id, workspace_id, product_id, payload, idempotency_key)
    )
    return {"run_id": run_id}


async def _external_draft(
    session: AsyncSession,
    identity,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    body: ExternalDraftBody,
    key: str,
) -> dict:
    """Store text written by an external agent as a draft; it follows the normal QA/approval path.

    The text is untrusted data. It is attributed to the token's user (``author_type='user'``) so
    the self-approval policy applies, and carries ``external_agent:<token name>`` provenance.
    """
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    if not valid_channel_format(body.channel, body.format):
        raise service.ContentError("invalid_channel_format", 422)
    canonical = canonical_body(body.format, body.body)
    asset_id = uuid5(NAMESPACE_URL, f"aura-external-draft:{tenant_id}:{workspace_id}:{key}")
    provenance = f"external_agent:{identity.token_name or 'console'}"
    try:
        async with tenant_transaction(session, tenant_id, workspace_id):
            product = (
                await session.execute(
                    text(
                        "SELECT 1 FROM products WHERE id = :p AND tenant_id = :t "
                        "AND workspace_id = :w AND status = 'active'"
                    ),
                    {"p": product_id, "t": tenant_id, "w": workspace_id},
                )
            ).one_or_none()
            if product is None:
                raise service.ContentError("product_not_found", 404)
            existing = (
                await session.execute(
                    text(
                        "SELECT v.body_hash FROM content_assets a JOIN content_versions v "
                        "ON v.asset_id = a.id AND v.tenant_id = a.tenant_id AND v.number = 1 "
                        "WHERE a.id = :id AND a.tenant_id = :t AND a.workspace_id = :w"
                    ),
                    {"id": asset_id, "t": tenant_id, "w": workspace_id},
                )
            ).one_or_none()
            if existing is not None:
                if existing.body_hash != body_hash(canonical):
                    raise IdempotencyConflictError
            else:
                await service.create_agent_asset(
                    session, tenant_id=tenant_id, workspace_id=workspace_id,
                    actor_user_id=auth.user_id, product_id=product_id, channel=body.channel,
                    format=body.format, title=body.title, body=body.body, claims=[],
                    run_id=None, index=0, asset_id=asset_id, provenance=provenance,
                    author_type="user", audit_action="content.asset.external_drafted",
                )  # fmt: skip
    except IntegrityError:
        pass  # a concurrent identical request created the same deterministic asset
    return await service.get_content(session, identity, tenant_id, workspace_id, asset_id)


@router.post("/products/{product_id}/content/external-draft", status_code=201)
async def create_external_draft(
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    payload: ExternalDraftBody,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict:
    return await _guard(
        _external_draft(
            session, identity, tenant_id, workspace_id, product_id, payload, idempotency_key
        )
    )


@router.get("/agent-runs/{run_id}")
async def get_agent_run(
    tenant_id: UUID, workspace_id: UUID, run_id: UUID, identity: Identity, session: SessionDep
) -> dict:
    async def load() -> dict:
        await authorize_membership(
            session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
        )
        async with tenant_transaction(session, tenant_id, workspace_id):
            run = (
                await session.execute(
                    text(
                        "SELECT id, agent_key, status, error_code, started_at, finished_at "
                        "FROM agent_runs WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                    ),
                    {"id": run_id, "t": tenant_id, "w": workspace_id},
                )
            ).one_or_none()
            if run is None:
                raise service.ContentError("run_not_found", 404)
            assets = (
                await session.execute(
                    text(
                        "SELECT id FROM content_assets WHERE created_by_run = :id "
                        "AND tenant_id = :t AND workspace_id = :w ORDER BY created_at, id"
                    ),
                    {"id": run_id, "t": tenant_id, "w": workspace_id},
                )
            ).all()
        return {
            "id": run.id, "agent_key": run.agent_key, "status": run.status,
            "error_code": run.error_code, "asset_ids": [a.id for a in assets],
            "started_at": run.started_at, "finished_at": run.finished_at,
        }  # fmt: skip

    return await _guard(load())


@router.get("/content")
async def list_content(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: SessionDep,
    product_id: UUID | None = None,
    status: Annotated[
        Literal["draft", "in_review", "approved", "rejected", "scheduled", "published", "archived"]
        | None,
        Query(),
    ] = None,
    channel: Channel | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    cursor: str | None = None,
) -> dict:
    try:
        decoded = decode_cursor(cursor) if cursor else None
    except Exception as exc:
        raise HTTPException(422, detail={"code": "invalid_cursor"}) from exc
    page = await _guard(
        service.list_content(
            session,
            identity,
            tenant_id,
            workspace_id,
            product_id=product_id,
            status=status,
            channel=channel,
            limit=limit,
            cursor=decoded,
        )  # fmt: skip
    )
    last = page["last"]
    return {"items": page["items"], "next_cursor": encode_cursor(*last) if last else None}


@router.get("/content/{asset_id}")
async def get_content(
    tenant_id: UUID, workspace_id: UUID, asset_id: UUID, identity: Identity, session: SessionDep
) -> dict:
    return await _guard(service.get_content(session, identity, tenant_id, workspace_id, asset_id))


@router.patch("/content/{asset_id}")
async def edit_content(
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    payload: EditBody,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict:
    return await _guard(
        service.edit_content(
            session,
            identity,
            tenant_id,
            workspace_id,
            asset_id,
            body=payload.body,
            version=payload.version,
            idempotency_key=idempotency_key,
            title=payload.title,
        )  # fmt: skip
    )


@router.post("/content/{asset_id}/submit")
async def submit_content(
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    payload: VersionBody,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict:
    return await _guard(
        service.submit_content(
            session,
            identity,
            tenant_id,
            workspace_id,
            asset_id,
            version=payload.version,
            key=idempotency_key,
        )  # fmt: skip
    )


@router.post("/content/{asset_id}/approve")
async def approve_content(
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    payload: ApproveBody,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict:
    return await _guard(
        service.approve_content(
            session,
            identity,
            tenant_id,
            workspace_id,
            asset_id,
            version=payload.version,
            note=payload.note,
            key=idempotency_key,
        )  # fmt: skip
    )


@router.post("/content/{asset_id}/reject")
async def reject_content(
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    payload: RejectBody,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict:
    return await _guard(
        service.reject_content(
            session,
            identity,
            tenant_id,
            workspace_id,
            asset_id,
            version=payload.version,
            reason=payload.reason,
            key=idempotency_key,
        )  # fmt: skip
    )


@router.post("/content/{asset_id}/archive")
async def archive_content(
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    payload: VersionBody,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict:
    return await _guard(
        service.archive_content(
            session,
            identity,
            tenant_id,
            workspace_id,
            asset_id,
            version=payload.version,
            key=idempotency_key,
        )  # fmt: skip
    )


@router.get("/content-settings")
async def read_settings(
    tenant_id: UUID, workspace_id: UUID, identity: Identity, session: SessionDep
) -> dict:
    return await _guard(service.get_content_settings(session, identity, tenant_id, workspace_id))


@router.put("/content-settings")
async def write_settings(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: SettingsBody,
    response: Response,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
) -> dict:
    return await _guard(
        service.put_content_settings(
            session,
            identity,
            tenant_id,
            workspace_id,
            allow_self_approval=payload.allow_self_approval,
            expected_version=payload.expected_version,
            idempotency_key=idempotency_key,
        )  # fmt: skip
    )
