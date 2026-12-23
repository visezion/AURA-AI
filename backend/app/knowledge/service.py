"""Knowledge source application service: authorized, idempotent, metered and audited."""

import hashlib
from dataclasses import dataclass
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.config import Settings
from app.core.entitlements import commit_reservation, reserve_quota
from app.core.jobs import enqueue_job
from app.core.pagination import Page, decode_time_id, make_page
from app.core.tenancy import tenant_transaction
from app.knowledge.github import parse_repo
from app.knowledge.ingest import FILE_CONTENT_TYPES, JOB_TYPE
from app.knowledge.retrieval import RetrievedChunk, retrieve
from app.knowledge.safefetch import FetchError, assert_public_host, validate_url_syntax

SOURCE_ENTITLEMENT = "knowledge.sources.count"
KINDS = frozenset({"url", "github_repo", "text", "file"})
STALE_AFTER_MINUTES = 15
LIST_LIMIT = 200


class KnowledgeError(Exception):
    def __init__(self, code: str, status: int = 422) -> None:
        self.code = code
        self.status = status
        super().__init__(code)


@dataclass(frozen=True)
class SourceRef:
    id: UUID
    status: str
    idempotent_replay: bool = False


def _fingerprint(*parts: Any) -> str:
    return hashlib.sha256(
        "\x1f".join("" if p is None else str(p) for p in parts).encode()
    ).hexdigest()


async def _require_product(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, product_id: UUID
) -> None:
    found = (
        await session.execute(
            text(
                "SELECT 1 FROM products WHERE id = :id AND tenant_id = :t AND workspace_id = :w "
                "AND status::text <> 'archived'"
            ),
            {"id": product_id, "t": tenant_id, "w": workspace_id},
        )
    ).first()
    if found is None:
        raise KnowledgeError("product_not_found", 404)


async def _validated_fields(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    settings: Settings,
    *,
    kind: str,
    uri: str | None,
    title: str | None,
    inline_text: str | None,
    object_id: UUID | None,
    max_pages: int | None,
) -> dict[str, Any]:
    if kind not in KINDS:
        raise KnowledgeError("invalid_kind")
    fields: dict[str, Any] = {
        "kind": kind, "uri": None, "title": (title or "").strip()[:300] or None,
        "inline_text": None, "object_id": None, "crawl": {},
    }  # fmt: skip
    if kind == "url":
        if not uri:
            raise KnowledgeError("uri_required")
        try:
            _scheme, host, port = validate_url_syntax(uri.strip())
            # Literal private addresses are refused up front; DNS is re-checked at fetch time.
            await _literal_check(host, port)
        except FetchError as exc:
            raise KnowledgeError(exc.code) from exc
        fields["uri"] = uri.strip()
        pages = max_pages or settings.knowledge_default_max_pages
        fields["crawl"] = {"max_pages": max(1, min(pages, settings.knowledge_hard_max_pages))}
    elif kind == "github_repo":
        if not uri:
            raise KnowledgeError("uri_required")
        try:
            owner, repo = parse_repo(uri)
        except FetchError as exc:
            raise KnowledgeError(exc.code) from exc
        fields["uri"] = f"https://github.com/{owner}/{repo}"
    elif kind == "text":
        body = (inline_text or "").strip()
        if not body:
            raise KnowledgeError("text_required")
        if len(body) > settings.knowledge_text_max_chars:
            raise KnowledgeError("text_too_large", 413)
        fields["inline_text"] = body
    else:  # file
        if object_id is None:
            raise KnowledgeError("object_id_required")
        row = (
            await session.execute(
                text(
                    "SELECT scan_status, uploaded_at, content_type, display_name FROM "
                    "stored_objects WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                ),
                {"id": object_id, "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
        if row is None:
            raise KnowledgeError("object_not_found", 404)
        if row.scan_status != "clean" or row.uploaded_at is None:
            raise KnowledgeError("object_not_servable")
        if row.content_type not in FILE_CONTENT_TYPES:
            raise KnowledgeError("content_type_not_supported")
        fields["object_id"] = object_id
        fields["title"] = fields["title"] or row.display_name
    return fields


async def _literal_check(host: str, port: int) -> None:
    import ipaddress

    try:
        ipaddress.ip_address(host)
    except ValueError:
        return
    await assert_public_host(host, port)


def _replay_matches(row: Any, product_id: UUID, fields: dict[str, Any]) -> bool:
    return (
        row.product_id == product_id
        and row.kind == fields["kind"]
        and row.uri == fields["uri"]
        and row.object_id == fields["object_id"]
        and _fingerprint(row.inline_text) == _fingerprint(fields["inline_text"])
    )


async def create_source(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    *,
    settings: Settings,
    kind: str,
    uri: str | None,
    title: str | None,
    inline_text: str | None,
    object_id: UUID | None,
    max_pages: int | None,
    idempotency_key: str,
) -> SourceRef:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        await _require_product(session, tenant_id, workspace_id, product_id)
        fields = await _validated_fields(
            session, tenant_id, workspace_id, settings, kind=kind, uri=uri, title=title,
            inline_text=inline_text, object_id=object_id, max_pages=max_pages,
        )  # fmt: skip
        existing = await _by_idempotency_key(session, tenant_id, idempotency_key)
    if existing is not None:
        if existing.workspace_id != workspace_id or not _replay_matches(
            existing, product_id, fields
        ):
            raise KnowledgeError("idempotency_conflict", 409)
        return SourceRef(existing.id, existing.status, True)

    reservation = await reserve_quota(
        session, tenant_id, workspace_id, SOURCE_ENTITLEMENT, 1,
        f"knowledge:source:{idempotency_key}",
    )  # fmt: skip
    source_id = uuid4()
    try:
        async with tenant_transaction(session, tenant_id, workspace_id):
            await session.execute(
                text(
                    "INSERT INTO knowledge_sources (id, tenant_id, workspace_id, product_id, "
                    "kind, uri, title, inline_text, object_id, crawl, idempotency_key, "
                    "created_by, updated_by) VALUES (:id, :t, :w, :p, :kind, :uri, :title, "
                    ":inline_text, :object_id, CAST(:crawl AS jsonb), :key, :user, :user)"
                ),
                {
                    "id": source_id, "t": tenant_id, "w": workspace_id, "p": product_id,
                    "kind": fields["kind"], "uri": fields["uri"], "title": fields["title"],
                    "inline_text": fields["inline_text"], "object_id": fields["object_id"],
                    "crawl": _json(fields["crawl"]), "key": idempotency_key,
                    "user": auth.user_id,
                },
            )  # fmt: skip
            await write_audit_event(
                session, tenant_id=tenant_id, workspace_id=workspace_id,
                actor_user_id=auth.user_id, action="knowledge.source.created",
                resource_type="knowledge_source", resource_id=source_id,
                idempotency_key=idempotency_key,
            )  # fmt: skip
    except IntegrityError as exc:
        async with tenant_transaction(session, tenant_id, workspace_id):
            raced = await _by_idempotency_key(session, tenant_id, idempotency_key)
        if raced is not None and _replay_matches(raced, product_id, fields):
            return SourceRef(raced.id, raced.status, True)
        raise KnowledgeError("source_conflict", 409) from exc
    await commit_reservation(session, tenant_id, workspace_id, reservation.reservation_id)
    await _enqueue(tenant_id, workspace_id, session, source_id, 1, auth.user_id)
    return SourceRef(source_id, "queued")


def _json(value: dict[str, Any]) -> str:
    import json

    return json.dumps(value, sort_keys=True)


async def _by_idempotency_key(session: AsyncSession, tenant_id: UUID, key: str):
    return (
        await session.execute(
            text(
                "SELECT id, workspace_id, product_id, kind, uri, object_id, inline_text, status "
                "FROM knowledge_sources WHERE tenant_id = :t AND idempotency_key = :key"
            ),
            {"t": tenant_id, "key": key},
        )
    ).one_or_none()


async def _enqueue(
    tenant_id: UUID,
    workspace_id: UUID,
    session: AsyncSession,
    source_id: UUID,
    version: int,
    actor: UUID,
) -> None:
    await enqueue_job(
        session, tenant_id, workspace_id, JOB_TYPE,
        {"source_id": str(source_id), "version": version},
        f"knowledge:ingest:{source_id}:{version}",
        max_attempts=3, actor_user_id=actor,
    )  # fmt: skip


async def list_sources(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    *,
    limit: int = LIST_LIMIT,
    cursor: str | None = None,
) -> Page:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    after = decode_time_id(cursor)
    async with tenant_transaction(session, tenant_id, workspace_id):
        await _require_product(session, tenant_id, workspace_id, product_id)
        rows = (
            await session.execute(
                text(
                    "SELECT s.id, s.kind, s.uri, s.title, s.status, s.error_code, "
                    "s.last_ingested_at, s.version, s.created_at, "
                    "(SELECT count(*) FROM knowledge_documents d WHERE d.source_id = s.id) "
                    "AS document_count, "
                    "(SELECT count(*) FROM knowledge_chunks c WHERE c.source_id = s.id) "
                    "AS chunk_count FROM knowledge_sources s WHERE s.tenant_id = :t "
                    "AND s.workspace_id = :w AND s.product_id = :p "
                    "AND (CAST(:ca AS timestamptz) IS NULL OR (s.created_at, s.id) < "
                    "(CAST(:ca AS timestamptz), CAST(:ci AS uuid))) "
                    "ORDER BY s.created_at DESC, s.id DESC LIMIT :n"
                ),
                {
                    "t": tenant_id,
                    "w": workspace_id,
                    "p": product_id,
                    "ca": after[0] if after else None,
                    "ci": after[1] if after else None,
                    "n": limit + 1,
                },
            )
        ).all()
    return make_page(
        rows, limit, [dict(row._mapping) for row in rows], lambda r: (r.created_at, r.id)
    )


async def refresh_source(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    source_id: UUID,
    *,
    idempotency_key: str,
) -> SourceRef:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    action = "knowledge.source.refresh_requested"
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    "SELECT id, status, version, updated_at < now() - make_interval(mins => :m) "
                    "AS stale FROM knowledge_sources WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w AND product_id = :p FOR UPDATE"
                ),
                {"id": source_id, "t": tenant_id, "w": workspace_id, "p": product_id,
                 "m": STALE_AFTER_MINUTES},
            )
        ).one_or_none()  # fmt: skip
        if row is None:
            raise KnowledgeError("source_not_found", 404)
        replayed = (
            await session.execute(
                text(
                    "SELECT 1 FROM audit_events WHERE tenant_id = :t AND action = :a "
                    "AND idempotency_key = :k"
                ),
                {"t": tenant_id, "a": action, "k": idempotency_key},
            )
        ).first()
        if replayed is not None:
            return SourceRef(row.id, row.status, True)
        if row.status == "disabled":
            raise KnowledgeError("source_disabled", 409)
        if row.status in {"queued", "ingesting"} and not row.stale:
            return SourceRef(row.id, row.status, True)
        version = row.version + 1
        await session.execute(
            text(
                "UPDATE knowledge_sources SET version = :v, status = 'queued', "
                "error_code = NULL, updated_by = :u, updated_at = now() WHERE id = :id "
                "AND tenant_id = :t AND workspace_id = :w"
            ),
            {"v": version, "u": auth.user_id, "id": source_id, "t": tenant_id,
             "w": workspace_id},
        )  # fmt: skip
        await write_audit_event(
            session, tenant_id=tenant_id, workspace_id=workspace_id,
            actor_user_id=auth.user_id, action=action, resource_type="knowledge_source",
            resource_id=source_id, idempotency_key=idempotency_key,
        )  # fmt: skip
    await _enqueue(tenant_id, workspace_id, session, source_id, version, auth.user_id)
    return SourceRef(source_id, "queued")


async def delete_source(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    source_id: UUID,
    *,
    idempotency_key: str,
) -> None:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        deleted = (
            await session.execute(
                text(
                    "DELETE FROM knowledge_sources WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w AND product_id = :p RETURNING id"
                ),
                {"id": source_id, "t": tenant_id, "w": workspace_id, "p": product_id},
            )
        ).one_or_none()  # documents and chunks cascade
        if deleted is None:
            raise KnowledgeError("source_not_found", 404)
        await write_audit_event(
            session, tenant_id=tenant_id, workspace_id=workspace_id,
            actor_user_id=auth.user_id, action="knowledge.source.deleted",
            resource_type="knowledge_source", resource_id=source_id,
            idempotency_key=idempotency_key,
        )  # fmt: skip


async def search(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    query: str,
    limit: int,
) -> list[RetrievedChunk]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        await _require_product(session, tenant_id, workspace_id, product_id)
    return await retrieve(session, tenant_id, workspace_id, product_id, query, limit)
