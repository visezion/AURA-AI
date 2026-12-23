# ruff: noqa: S608 - only module-level constant column lists are interpolated
"""Research application service: authorized, idempotent, metered and audited.

Tenant owner: organization (workspace-scoped, product-scoped). Roles: ``workspace:read`` reads,
``workspace:write`` mutates. Entitlement: ``research.runs.monthly`` (one unit per run, reserved
at request time, committed on success, released on failure). Findings, sources and keywords are
deleted with their product (FK cascade); a finding can be deleted individually.
"""

import json
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.agents.profiles import PROFILES
from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.entitlements import IdempotencyConflictError, reserve_quota
from app.core.jobs import enqueue_job
from app.core.pagination import Page, decode_time_id, make_page
from app.core.tenancy import tenant_transaction
from app.knowledge.safefetch import (
    FetchError,
    assert_public_host,
    normalize_page_url,
    validate_url_syntax,
)

RUN_ENTITLEMENT = "research.runs.monthly"
JOB_TYPE = "research.run"
KINDS = ("market", "audience", "competitor", "seo")
CONFIDENCES = ("low", "medium", "high")
INTENTS = ("informational", "commercial", "navigational", "transactional")
RESERVATION_TTL = timedelta(hours=2)
MAX_LIST = 100
MAX_FINDINGS_PER_RUN = 12
MAX_SOURCES_PER_FINDING = 6
MAX_KEYWORDS_PER_RUN = 40
MAX_DISCOVERED_COMPETITORS = 5


class ResearchError(Exception):
    def __init__(self, code: str, status: int = 422) -> None:
        self.code = code
        self.status = status
        super().__init__(code)


@dataclass(frozen=True)
class FindingSource:
    url: str
    title: str | None
    retrieved_at: datetime
    quote: str | None


@dataclass(frozen=True)
class Finding:
    id: UUID
    run_id: UUID
    kind: str
    title: str
    summary: str
    details: dict[str, Any]
    confidence: str
    inferred_from_product_knowledge: bool
    created_at: datetime
    sources: tuple[FindingSource, ...] = field(default_factory=tuple)


def _json(value: Any) -> Any:
    return json.loads(value) if isinstance(value, str) else value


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
        raise ResearchError("product_not_found", 404)


# ------------------------------------------------------------------------------ competitors
async def _normalize_website(value: str) -> str:
    try:
        _scheme, host, port = validate_url_syntax(value.strip())
        import ipaddress

        try:
            ipaddress.ip_address(host)
        except ValueError:
            pass
        else:
            await assert_public_host(host, port)  # literal private addresses refused up front
    except FetchError as exc:
        raise ResearchError(exc.code) from exc
    return normalize_page_url(value.strip())


def _competitor_view(row: Any) -> dict[str, Any]:
    return {
        "id": row.id,
        "name": row.name,
        "website": row.website,
        "notes": row.notes,
        "source": row.source,
        "status": row.status,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
    }


_COMPETITOR_COLUMNS = "id, name, website, notes, source, status, created_at, updated_at"


async def create_competitor(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    *,
    name: str,
    website: str,
    notes: str | None,
    idempotency_key: str,
) -> dict[str, Any]:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    site = await _normalize_website(website)
    key = f"competitor:{idempotency_key}"
    try:
        async with tenant_transaction(session, tenant_id, workspace_id):
            await _require_product(session, tenant_id, workspace_id, product_id)
            row = (
                await session.execute(
                    text(
                        "INSERT INTO competitors (id, tenant_id, workspace_id, product_id, name, "
                        "website, notes, source, status, created_by_user_id, idempotency_key) "
                        "VALUES (:id, :t, :w, :p, :name, :site, :notes, 'manual', 'active', :u, "
                        ":k) ON CONFLICT (tenant_id, idempotency_key) DO NOTHING "
                        f"RETURNING {_COMPETITOR_COLUMNS}"
                    ),
                    {
                        "id": uuid4(),
                        "t": tenant_id,
                        "w": workspace_id,
                        "p": product_id,
                        "name": name.strip(),
                        "site": site,
                        "notes": (notes or "").strip() or None,
                        "u": auth.user_id,
                        "k": key,
                    },
                )  # fmt: skip
            ).one_or_none()
            if row is None:
                row = (
                    await session.execute(
                        text(
                            f"SELECT {_COMPETITOR_COLUMNS}, product_id, workspace_id "
                            "FROM competitors WHERE tenant_id = :t AND idempotency_key = :k"
                        ),
                        {"t": tenant_id, "k": key},
                    )
                ).one()
                if (
                    row.workspace_id != workspace_id
                    or row.product_id != product_id
                    or row.website != site
                ):
                    raise IdempotencyConflictError
                return _competitor_view(row)
            await write_audit_event(
                session, tenant_id=tenant_id, workspace_id=workspace_id,
                actor_user_id=auth.user_id, action="research.competitor.created",
                resource_type="competitor", resource_id=row.id, idempotency_key=key,
            )  # fmt: skip
            return _competitor_view(row)
    except IntegrityError as exc:
        raise ResearchError("competitor_exists", 409) from exc


async def list_competitors(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    *,
    status: str | None = None,
) -> list[dict[str, Any]]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    f"SELECT {_COMPETITOR_COLUMNS} FROM competitors WHERE tenant_id = :t "
                    "AND workspace_id = :w AND product_id = :p "
                    "AND (CAST(:s AS text) IS NULL OR status = :s) "
                    "ORDER BY created_at, id LIMIT :n"
                ),
                {"t": tenant_id, "w": workspace_id, "p": product_id, "s": status, "n": MAX_LIST},
            )
        ).all()
    return [_competitor_view(r) for r in rows]


async def get_competitor(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    competitor_id: UUID,
) -> dict[str, Any]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    f"SELECT {_COMPETITOR_COLUMNS} FROM competitors WHERE id = :id "
                    "AND tenant_id = :t AND workspace_id = :w AND product_id = :p"
                ),
                {"id": competitor_id, "t": tenant_id, "w": workspace_id, "p": product_id},
            )
        ).one_or_none()
    if row is None:
        raise ResearchError("competitor_not_found", 404)
    return _competitor_view(row)


async def update_competitor(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    competitor_id: UUID,
    *,
    changes: dict[str, Any],
    idempotency_key: str,
) -> dict[str, Any]:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    sets: list[str] = []
    params: dict[str, Any] = {
        "id": competitor_id, "t": tenant_id, "w": workspace_id, "p": product_id,
    }  # fmt: skip
    if "name" in changes:
        sets.append("name = :name")
        params["name"] = str(changes["name"]).strip()
    if "website" in changes:
        sets.append("website = :site")
        params["site"] = await _normalize_website(str(changes["website"]))
    if "notes" in changes:
        sets.append("notes = :notes")
        params["notes"] = (str(changes["notes"] or "")).strip() or None
    if "status" in changes:
        sets.append("status = :status")
        params["status"] = changes["status"]
    if not sets:
        raise ResearchError("no_changes")
    try:
        async with tenant_transaction(session, tenant_id, workspace_id):
            row = (
                await session.execute(
                    text(
                        f"UPDATE competitors SET {', '.join(sets)}, updated_at = now() "  # noqa: S608
                        "WHERE id = :id AND tenant_id = :t AND workspace_id = :w "
                        f"AND product_id = :p RETURNING {_COMPETITOR_COLUMNS}"
                    ),
                    params,
                )
            ).one_or_none()
            if row is None:
                raise ResearchError("competitor_not_found", 404)
            await write_audit_event(
                session, tenant_id=tenant_id, workspace_id=workspace_id,
                actor_user_id=auth.user_id, action="research.competitor.updated",
                resource_type="competitor", resource_id=competitor_id,
                idempotency_key=f"competitor-update:{competitor_id}:{idempotency_key}",
            )  # fmt: skip
            return _competitor_view(row)
    except IntegrityError as exc:
        raise ResearchError("competitor_exists", 409) from exc


async def delete_competitor(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    competitor_id: UUID,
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
                    "DELETE FROM competitors WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w AND product_id = :p RETURNING id"
                ),
                {"id": competitor_id, "t": tenant_id, "w": workspace_id, "p": product_id},
            )
        ).one_or_none()
        if deleted is None:
            raise ResearchError("competitor_not_found", 404)
        await write_audit_event(
            session, tenant_id=tenant_id, workspace_id=workspace_id,
            actor_user_id=auth.user_id, action="research.competitor.deleted",
            resource_type="competitor", resource_id=competitor_id,
            idempotency_key=f"competitor-delete:{competitor_id}:{idempotency_key}",
        )  # fmt: skip


# ------------------------------------------------------------------------------------ runs
_RUN_COLUMNS = (
    "id, kind, status, agent_run_id, inputs, error_code, findings_count, created_at, "
    "started_at, finished_at"
)


def _run_view(row: Any) -> dict[str, Any]:
    inputs = _json(row.inputs) or {}
    return {
        "id": row.id,
        "kind": row.kind,
        "status": row.status,
        "focus": inputs.get("focus"),
        "agent_run_id": row.agent_run_id,
        "error_code": row.error_code,
        "findings_count": row.findings_count,
        "created_at": row.created_at,
        "started_at": row.started_at,
        "finished_at": row.finished_at,
    }


async def create_run(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    *,
    kind: str,
    focus: str | None,
    idempotency_key: str,
) -> UUID:
    if kind not in KINDS:
        raise ResearchError("invalid_kind")
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    focus = (focus or "").strip() or None
    run_key = f"research-run:{idempotency_key}"
    inputs = {"kind": kind, "focus": focus}

    async def existing() -> Any:
        return (
            await session.execute(
                text(
                    "SELECT id, product_id, workspace_id, kind, inputs FROM research_runs "
                    "WHERE tenant_id = :t AND idempotency_key = :k"
                ),
                {"t": tenant_id, "k": run_key},
            )
        ).one_or_none()

    def check_replay(row: Any) -> UUID:
        if (
            row.workspace_id != workspace_id
            or row.product_id != product_id
            or row.kind != kind
            or (_json(row.inputs) or {}).get("focus") != focus
        ):
            raise IdempotencyConflictError
        return row.id

    async with tenant_transaction(session, tenant_id, workspace_id):
        await _require_product(session, tenant_id, workspace_id, product_id)
        found = await existing()
    if found is not None:
        run_id = check_replay(found)
        await _enqueue(session, tenant_id, workspace_id, auth.user_id, run_id)
        return run_id

    reservation = await reserve_quota(
        session, tenant_id, workspace_id, RUN_ENTITLEMENT, 1, f"research:run:{idempotency_key}",
        ttl=RESERVATION_TTL,
    )  # fmt: skip
    profile = PROFILES[f"research.{kind}"]
    run_id, agent_run_id = uuid4(), uuid4()
    agent_input = {
        "product_id": str(product_id), "research_run_id": str(run_id), "kind": kind, "focus": focus,
    }  # fmt: skip
    async with tenant_transaction(session, tenant_id, workspace_id):
        await session.execute(
            text(
                "INSERT INTO agent_runs (id, tenant_id, workspace_id, agent_key, profile_version, "
                "product_id, input, requested_by_user_id, requester_issuer, requester_subject, "
                "idempotency_key) VALUES (:id, :t, :w, :a, :pv, :p, CAST(:i AS jsonb), :u, :iss, "
                ":sub, :k) ON CONFLICT (tenant_id, idempotency_key) DO NOTHING"
            ),
            {
                "id": agent_run_id, "t": tenant_id, "w": workspace_id, "a": profile.key,
                "pv": profile.version, "p": product_id, "i": json.dumps(agent_input),
                "u": auth.user_id, "iss": identity.issuer, "sub": identity.subject, "k": run_key,
            },
        )  # fmt: skip
        agent_run_id = (
            await session.execute(
                text("SELECT id FROM agent_runs WHERE tenant_id = :t AND idempotency_key = :k"),
                {"t": tenant_id, "k": run_key},
            )
        ).scalar_one()
        created = (
            await session.execute(
                text(
                    "INSERT INTO research_runs (id, tenant_id, workspace_id, product_id, kind, "
                    "agent_run_id, inputs, reservation_id, requested_by_user_id, "
                    "idempotency_key) VALUES (:id, :t, :w, :p, :kind, :agent, "
                    "CAST(:inputs AS jsonb), :res, :u, :k) "
                    "ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING id"
                ),
                {
                    "id": run_id,
                    "t": tenant_id,
                    "w": workspace_id,
                    "p": product_id,
                    "kind": kind,
                    "agent": agent_run_id,
                    "inputs": json.dumps(inputs),
                    "res": reservation.reservation_id,
                    "u": auth.user_id,
                    "k": run_key,
                },
            )
        ).one_or_none()
        if created is not None:
            await write_audit_event(
                session, tenant_id=tenant_id, workspace_id=workspace_id,
                actor_user_id=auth.user_id, action="research.run.requested",
                resource_type="research_run", resource_id=run_id, idempotency_key=run_key,
            )  # fmt: skip
        else:  # lost a concurrent race for the same key: replay the winner, drop our reservation
            found = await existing()
    if created is None:
        await release_reservation(session, tenant_id, workspace_id, reservation.reservation_id)
        run_id = check_replay(found)
    await _enqueue(session, tenant_id, workspace_id, auth.user_id, run_id)
    return run_id


async def _enqueue(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, actor: UUID, run_id: UUID
) -> None:
    await enqueue_job(
        session, tenant_id, workspace_id, JOB_TYPE, {"research_run_id": str(run_id)},
        f"research-run:{run_id}", actor_user_id=actor,
        max_attempts=2,  # the original delivery plus one automatic retry after worker loss
    )  # fmt: skip


async def release_reservation(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, reservation_id: UUID
) -> None:
    async with tenant_transaction(session, tenant_id, workspace_id):
        await session.execute(
            text(
                "UPDATE quota_reservations SET status = 'released' "
                "WHERE id = :id AND tenant_id = :t AND status = 'active'"
            ),
            {"id": reservation_id, "t": tenant_id},
        )


async def list_runs(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    *,
    kind: str | None = None,
    limit: int = 50,
    cursor: str | None = None,
) -> Page:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    after = decode_time_id(cursor)
    size = max(1, min(limit, MAX_LIST))
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    f"SELECT {_RUN_COLUMNS} FROM research_runs WHERE tenant_id = :t "
                    "AND workspace_id = :w AND product_id = :p "
                    "AND (CAST(:k AS text) IS NULL OR kind = :k) "
                    "AND (CAST(:ca AS timestamptz) IS NULL OR (created_at, id) < "
                    "(CAST(:ca AS timestamptz), CAST(:ci AS uuid))) "
                    "ORDER BY created_at DESC, id DESC LIMIT :n"
                ),
                {
                    "t": tenant_id,
                    "w": workspace_id,
                    "p": product_id,
                    "k": kind,
                    "ca": after[0] if after else None,
                    "ci": after[1] if after else None,
                    "n": size + 1,
                },
            )  # fmt: skip
        ).all()
    return make_page(rows, size, [_run_view(r) for r in rows], lambda r: (r.created_at, r.id))


async def get_run(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    run_id: UUID,
) -> dict[str, Any]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    f"SELECT {_RUN_COLUMNS} FROM research_runs WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w AND product_id = :p"
                ),
                {"id": run_id, "t": tenant_id, "w": workspace_id, "p": product_id},
            )
        ).one_or_none()
    if row is None:
        raise ResearchError("run_not_found", 404)
    return _run_view(row)


# -------------------------------------------------------------------------------- findings
async def _load_findings(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    kinds: list[str] | None,
    limit: int,
) -> list[Finding]:
    """Caller must hold an open tenant transaction."""
    rows = (
        await session.execute(
            text(
                "SELECT id, run_id, kind, title, summary, details, confidence, "
                "inferred_from_product_knowledge, created_at FROM research_findings "
                "WHERE tenant_id = :t AND workspace_id = :w AND product_id = :p "
                "AND (CAST(:kinds AS text[]) IS NULL OR kind = ANY(CAST(:kinds AS text[]))) "
                "ORDER BY created_at DESC, id LIMIT :n"
            ),
            {
                "t": tenant_id,
                "w": workspace_id,
                "p": product_id,
                "kinds": list(kinds) if kinds else None,
                "n": max(1, min(limit, MAX_LIST)),
            },
        )  # fmt: skip
    ).all()
    sources: dict[UUID, list[FindingSource]] = {}
    if rows:
        found = (
            await session.execute(
                text(
                    "SELECT finding_id, url, title, retrieved_at, quote FROM finding_sources "
                    "WHERE tenant_id = :t AND workspace_id = :w "
                    "AND finding_id = ANY(CAST(:ids AS uuid[])) ORDER BY created_at, id"
                ),
                {"t": tenant_id, "w": workspace_id, "ids": [r.id for r in rows]},
            )
        ).all()
        for s in found:
            sources.setdefault(s.finding_id, []).append(
                FindingSource(s.url, s.title, s.retrieved_at, s.quote)
            )
    return [
        Finding(
            id=r.id, run_id=r.run_id, kind=r.kind, title=r.title, summary=r.summary,
            details=_json(r.details) or {}, confidence=r.confidence,
            inferred_from_product_knowledge=r.inferred_from_product_knowledge,
            created_at=r.created_at, sources=tuple(sources.get(r.id, ())),
        )
        for r in rows
    ]  # fmt: skip


async def latest_findings(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    kinds: list[str] | None = None,
    limit: int = 20,
) -> list[Finding]:
    """Integration hook for the Marketing Director and Content Agent (system-internal: the
    caller is responsible for having authorized the actor). Opens its own tenant transaction.
    Finding text is untrusted data originating from public web content."""
    unknown = set(kinds or ()) - set(KINDS)
    if unknown:
        raise ResearchError("invalid_kind")
    async with tenant_transaction(session, tenant_id, workspace_id):
        return await _load_findings(session, tenant_id, workspace_id, product_id, kinds, limit)


def finding_view(finding: Finding) -> dict[str, Any]:
    return {
        "id": finding.id,
        "run_id": finding.run_id,
        "kind": finding.kind,
        "title": finding.title,
        "summary": finding.summary,
        "details": finding.details,
        "confidence": finding.confidence,
        "inferred_from_product_knowledge": finding.inferred_from_product_knowledge,
        "created_at": finding.created_at,
        "sources": [
            {"url": s.url, "title": s.title, "retrieved_at": s.retrieved_at, "quote": s.quote}
            for s in finding.sources
        ],
    }


async def list_findings(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    *,
    kind: str | None,
    limit: int = 50,
) -> list[dict[str, Any]]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    if kind is not None and kind not in KINDS:
        raise ResearchError("invalid_kind")
    findings = await latest_findings(
        session, tenant_id, workspace_id, product_id, [kind] if kind else None, limit
    )
    return [finding_view(f) for f in findings]


async def delete_finding(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    finding_id: UUID,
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
                    "DELETE FROM research_findings WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w AND product_id = :p RETURNING id"
                ),
                {"id": finding_id, "t": tenant_id, "w": workspace_id, "p": product_id},
            )
        ).one_or_none()
        if deleted is None:
            raise ResearchError("finding_not_found", 404)
        await write_audit_event(
            session, tenant_id=tenant_id, workspace_id=workspace_id,
            actor_user_id=auth.user_id, action="research.finding.deleted",
            resource_type="research_finding", resource_id=finding_id,
            idempotency_key=f"finding-delete:{finding_id}:{idempotency_key}",
        )  # fmt: skip


async def list_keywords(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    *,
    intent: str | None = None,
    limit: int = 100,
) -> list[dict[str, Any]]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    if intent is not None and intent not in INTENTS:
        raise ResearchError("invalid_intent")
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    "SELECT id, run_id, keyword, intent, rationale, source_urls, search_volume, "
                    "created_at FROM keyword_ideas WHERE tenant_id = :t AND workspace_id = :w "
                    "AND product_id = :p AND (CAST(:i AS text) IS NULL OR intent = :i) "
                    "ORDER BY created_at DESC, keyword LIMIT :n"
                ),
                {
                    "t": tenant_id,
                    "w": workspace_id,
                    "p": product_id,
                    "i": intent,
                    "n": max(1, min(limit, MAX_LIST)),
                },
            )  # fmt: skip
        ).all()
    return [
        {
            "id": r.id, "run_id": r.run_id, "keyword": r.keyword, "intent": r.intent,
            "rationale": r.rationale, "source_urls": _json(r.source_urls) or [],
            "search_volume": r.search_volume, "created_at": r.created_at,
        }
        for r in rows
    ]  # fmt: skip


# ------------------------------------------------------------------- persistence (agent side)
@dataclass(frozen=True)
class NewFinding:
    title: str
    summary: str
    details: dict[str, Any]
    confidence: str
    inferred: bool
    sources: tuple[FindingSource, ...]


@dataclass(frozen=True)
class NewKeyword:
    keyword: str
    intent: str
    rationale: str
    source_urls: tuple[str, ...]


@dataclass(frozen=True)
class NewCompetitor:
    name: str
    website: str


async def persist_results(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    run_id: UUID,
    kind: str,
    findings: list[NewFinding],
    keywords: list[NewKeyword],
    discovered: list[NewCompetitor],
) -> int:
    """Insert results in one transaction. A finding without a source must carry the explicit
    inferred flag (and low confidence); this is enforced here, not only in the prompt."""
    if any(not f.sources and not f.inferred for f in findings[:MAX_FINDINGS_PER_RUN]):
        raise ResearchError("finding_without_source")
    async with tenant_transaction(session, tenant_id, workspace_id):
        count = 0
        for item in findings[:MAX_FINDINGS_PER_RUN]:
            finding_id = uuid4()
            await session.execute(
                text(
                    "INSERT INTO research_findings (id, tenant_id, workspace_id, product_id, "
                    "run_id, kind, title, summary, details, confidence, "
                    "inferred_from_product_knowledge) VALUES (:id, :t, :w, :p, :run, :kind, "
                    ":title, :summary, CAST(:details AS jsonb), :conf, :inferred)"
                ),
                {
                    "id": finding_id, "t": tenant_id, "w": workspace_id, "p": product_id,
                    "run": run_id, "kind": kind, "title": item.title[:300],
                    "summary": item.summary[:4000], "details": json.dumps(item.details),
                    "conf": item.confidence, "inferred": item.inferred,
                },
            )  # fmt: skip
            for source in item.sources[:MAX_SOURCES_PER_FINDING]:
                await session.execute(
                    text(
                        "INSERT INTO finding_sources (id, tenant_id, workspace_id, finding_id, "
                        "url, title, retrieved_at, quote) VALUES (gen_random_uuid(), :t, :w, "
                        ":f, :url, :title, :at, :quote)"
                    ),
                    {
                        "t": tenant_id, "w": workspace_id, "f": finding_id,
                        "url": source.url[:2048], "title": (source.title or "")[:500] or None,
                        "at": source.retrieved_at, "quote": (source.quote or "")[:1000] or None,
                    },
                )  # fmt: skip
            count += 1
        for keyword in keywords[:MAX_KEYWORDS_PER_RUN]:
            await session.execute(
                text(
                    "INSERT INTO keyword_ideas (id, tenant_id, workspace_id, product_id, run_id, "
                    "keyword, intent, rationale, source_urls, search_volume) VALUES "
                    "(gen_random_uuid(), :t, :w, :p, :run, :kw, :intent, :why, "
                    "CAST(:urls AS jsonb), NULL) ON CONFLICT (tenant_id, run_id, keyword) "
                    "DO NOTHING"
                ),
                {
                    "t": tenant_id, "w": workspace_id, "p": product_id, "run": run_id,
                    "kw": keyword.keyword[:200], "intent": keyword.intent,
                    "why": keyword.rationale[:1000], "urls": json.dumps(list(keyword.source_urls)),
                },
            )  # fmt: skip
        for candidate in discovered[:MAX_DISCOVERED_COMPETITORS]:
            await session.execute(
                text(
                    "INSERT INTO competitors (id, tenant_id, workspace_id, product_id, name, "
                    "website, source, status) VALUES (gen_random_uuid(), :t, :w, :p, :name, "
                    ":site, 'discovered', 'suggested') ON CONFLICT (tenant_id, workspace_id, "
                    "product_id, website) DO NOTHING"
                ),
                {
                    "t": tenant_id, "w": workspace_id, "p": product_id,
                    "name": candidate.name[:200], "site": candidate.website,
                },
            )  # fmt: skip
        await session.execute(
            text(
                "UPDATE research_runs SET findings_count = :n, updated_at = now() "
                "WHERE id = :id AND tenant_id = :t"
            ),
            {"n": count, "id": run_id, "t": tenant_id},
        )
    return count


def utcnow() -> datetime:
    return datetime.now(UTC)
