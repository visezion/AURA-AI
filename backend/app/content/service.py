"""Content assets, versions, QA persistence, review workflow and publishing hand-off.

Tenant boundary: every statement filters ``tenant_id`` and ``workspace_id`` in addition to
forced RLS. Mutations are authorized default-deny, optimistic (asset ``version``), idempotent
(replay detected through the audit event for the same action and key) and audit in the same
transaction. Version rows, claims, evidence, approvals and policy decisions are append-only.
"""

import json
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.content.qa import ClaimInfo as QAClaim
from app.content.qa import (
    QAPolicy,
    QAReport,
    body_hash,
    canonical_body,
    content_items,
    merge_review,
    normalized_hash,
    run_deterministic_qa,
)
from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.entitlements import reserve_quota  # noqa: F401 - re-exported for the writer
from app.core.tenancy import tenant_transaction

APPROVAL_POLICY_VERSION = "content-approval/2026.12-v1"
MAX_BODY_CHARS = 50_000
EDITABLE = frozenset({"draft", "in_review", "approved", "rejected"})
ARCHIVABLE = EDITABLE
GENERATION_ENTITLEMENT = "content.generations.monthly"


class ContentError(Exception):
    def __init__(self, code: str, status: int = 409) -> None:
        self.code = code
        self.status = status
        super().__init__(code)


class NotPublishableError(ContentError):
    def __init__(self, code: str) -> None:
        super().__init__(code, 409)


@dataclass(frozen=True)
class DraftEvidence:
    chunk_id: UUID
    source_uri: str | None
    quote: str


@dataclass(frozen=True)
class DraftClaim:
    text: str
    status: str
    evidence: tuple[DraftEvidence, ...] = ()


@dataclass(frozen=True)
class PublishableContent:
    asset_id: UUID
    version_id: UUID
    channel: str
    format: str
    body: str
    items: list[str] = field(default_factory=list)


def display_name(identity: IdentityPrincipal) -> str:
    name = identity.display_name or (identity.email or "").split("@")[0] or "member"
    return name[:160]


# ---------------------------------------------------------------------------- shared SQL
_ASSET_COLUMNS = (
    "id, product_id, channel, format, status, current_version_id, qa_status, title, version, "
    "created_by_run, updated_at, provenance"
)


async def _load_asset(
    session: AsyncSession, t: UUID, w: UUID, asset_id: UUID, *, lock: bool = False
) -> Any:
    row = (
        await session.execute(
            text(
                f"SELECT {_ASSET_COLUMNS} FROM content_assets "  # noqa: S608
                f"WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                f"{' FOR UPDATE' if lock else ''}"
            ),
            {"id": asset_id, "t": t, "w": w},
        )
    ).one_or_none()
    if row is None:
        raise ContentError("content_not_found", 404)
    return row


async def _replayed(session: AsyncSession, t: UUID, action: str, key: str, asset_id: UUID) -> bool:
    row = (
        await session.execute(
            text(
                "SELECT resource_id FROM audit_events WHERE tenant_id = :t AND action = :a "
                "AND idempotency_key = :k"
            ),
            {"t": t, "a": action, "k": key},
        )
    ).one_or_none()
    if row is None:
        return False
    if row.resource_id != asset_id:
        raise ContentError("idempotency_conflict")
    return True


async def _audit(
    session: AsyncSession, t: UUID, w: UUID, actor: UUID, action: str, asset_id: UUID, key: str
) -> None:
    await write_audit_event(
        session,
        tenant_id=t,
        workspace_id=w,
        actor_user_id=actor,
        action=action,
        resource_type="content_asset",
        resource_id=asset_id,
        idempotency_key=key,
    )


async def _bump(
    session: AsyncSession,
    t: UUID,
    w: UUID,
    asset: Any,
    expected_version: int,
    status: str,
    **extra: Any,
) -> None:
    if asset.version != expected_version:
        raise ContentError("version_conflict")
    assignments = "".join(f", {column} = :{column}" for column in extra)
    result = await session.execute(
        text(
            f"UPDATE content_assets SET status = :status, version = version + 1, "  # noqa: S608
            f"updated_at = now(){assignments} WHERE id = :id AND tenant_id = :t "
            f"AND workspace_id = :w AND version = :v"
        ),
        {"status": status, "id": asset.id, "t": t, "w": w, "v": expected_version, **extra},
    )
    if result.rowcount != 1:
        raise ContentError("version_conflict")


async def _recent_bodies(
    session: AsyncSession, t: UUID, w: UUID, product_id: UUID, exclude: UUID | None
) -> list[tuple[UUID, str]]:
    rows = (
        await session.execute(
            text(
                "SELECT a.id, v.body FROM content_assets a JOIN content_versions v "
                "ON v.id = a.current_version_id AND v.tenant_id = a.tenant_id "
                "AND v.workspace_id = a.workspace_id "
                "WHERE a.tenant_id = :t AND a.workspace_id = :w "
                "AND a.product_id = :p AND a.status NOT IN ('archived', 'rejected') "
                "AND (CAST(:x AS uuid) IS NULL OR a.id <> :x) ORDER BY a.updated_at DESC LIMIT 200"
            ),
            {"t": t, "w": w, "p": product_id, "x": exclude},
        )
    ).all()
    return [(row.id, row.body) for row in rows]


async def _profile_text(session: AsyncSession, t: UUID, w: UUID, product_id: UUID) -> str:
    row = (
        await session.execute(
            text(
                "SELECT p.name, p.description, pp.value_proposition FROM products p "
                "LEFT JOIN product_profiles pp ON pp.product_id = p.id "
                "AND pp.tenant_id = p.tenant_id "
                "AND pp.workspace_id = p.workspace_id "
                "WHERE p.id = :p AND p.tenant_id = :t AND p.workspace_id = :w"
            ),
            {"p": product_id, "t": t, "w": w},
        )
    ).one_or_none()
    return " ".join(str(v) for v in (row or ()) if v)


async def _version_claims(session: AsyncSession, t: UUID, w: UUID, version_id: UUID) -> list[Any]:
    return (
        await session.execute(
            text(
                "SELECT c.id, c.text, c.status, e.chunk_id, e.source_uri, e.quote "
                "FROM content_claims c LEFT JOIN claim_evidence e ON e.claim_id = c.id "
                "AND e.tenant_id = c.tenant_id AND e.workspace_id = c.workspace_id "
                "WHERE c.version_id = :v AND c.tenant_id = :t AND c.workspace_id = :w "
                "ORDER BY c.position, e.created_at, e.id"
            ),
            {"v": version_id, "t": t, "w": w},
        )
    ).all()


async def _write_qa(
    session: AsyncSession, t: UUID, w: UUID, asset_id: UUID, version_id: UUID, report: QAReport
) -> None:
    await session.execute(
        text(
            "INSERT INTO content_qa_results (id, tenant_id, workspace_id, version_id, status, "
            "checks, policy_version) VALUES (:id, :t, :w, :v, :s, CAST(:c AS jsonb), :p) "
            "ON CONFLICT (tenant_id, version_id) DO UPDATE SET status = EXCLUDED.status, "
            "checks = EXCLUDED.checks, policy_version = EXCLUDED.policy_version, "
            "updated_at = now()"
        ),
        {
            "id": uuid4(),
            "t": t,
            "w": w,
            "v": version_id,
            "s": report.status,
            "c": json.dumps(report.as_dicts()),
            "p": report.policy_version,
        },
    )
    await session.execute(
        text(
            "UPDATE content_assets SET qa_status = :s, updated_at = now() "
            "WHERE id = :id AND tenant_id = :t AND workspace_id = :w AND current_version_id = :v"
        ),
        {"s": report.status, "id": asset_id, "t": t, "w": w, "v": version_id},
    )


async def _insert_version(
    session: AsyncSession,
    t: UUID,
    w: UUID,
    asset_id: UUID,
    number: int,
    title: str | None,
    body: str,
    author_type: str,
    author_id: UUID | None,
) -> UUID:
    version_id = uuid4()
    await session.execute(
        text(
            "INSERT INTO content_versions (id, tenant_id, workspace_id, asset_id, number, title, "
            "body, author_type, author_id, body_hash, normalized_hash) VALUES (:id, :t, :w, :a, "
            ":n, :title, :body, :at, :au, :bh, :nh)"
        ),
        {
            "id": version_id,
            "t": t,
            "w": w,
            "a": asset_id,
            "n": number,
            "title": title,
            "body": body,
            "at": author_type,
            "au": author_id,
            "bh": body_hash(body),
            "nh": normalized_hash(body),
        },
    )
    return version_id


async def _insert_claims(
    session: AsyncSession, t: UUID, w: UUID, version_id: UUID, claims: list[DraftClaim]
) -> None:
    for position, claim in enumerate(claims):
        claim_id = uuid4()
        await session.execute(
            text(
                "INSERT INTO content_claims (id, tenant_id, workspace_id, version_id, position, "
                "text, status) VALUES (:id, :t, :w, :v, :p, :text, :s)"
            ),
            {
                "id": claim_id, "t": t, "w": w, "v": version_id, "p": position,
                "text": claim.text, "s": claim.status,
            },
        )  # fmt: skip
        for evidence in claim.evidence:
            await session.execute(
                text(
                    "INSERT INTO claim_evidence (id, tenant_id, workspace_id, claim_id, chunk_id, "
                    "source_uri, quote) VALUES (:id, :t, :w, :c, :chunk, :uri, :quote)"
                ),
                {
                    "id": uuid4(), "t": t, "w": w, "c": claim_id, "chunk": evidence.chunk_id,
                    "uri": evidence.source_uri, "quote": evidence.quote,
                },
            )  # fmt: skip


def _qa_claims(claims: list[DraftClaim]) -> list[QAClaim]:
    return [QAClaim(claim.text, claim.status) for claim in claims]


# ---------------------------------------------------------------------------- creation (agent)
async def create_agent_asset(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    workspace_id: UUID,
    actor_user_id: UUID,
    product_id: UUID,
    channel: str,
    format: str,  # noqa: A002
    title: str | None,
    body: str,
    claims: list[DraftClaim],
    run_id: UUID | None,
    index: int,
    asset_id: UUID | None = None,
    provenance: str | None = None,
    author_type: str = "agent",
    audit_action: str = "content.asset.generated",
) -> UUID:
    """Create a draft asset with version 1 and QA inside the caller's open tenant transaction.

    ``provenance`` marks text that was authored outside AURA (for example by an external agent
    through a personal access token). Such text is stored as ``author_type='user'`` attributed
    to the token's user so the self-approval policy applies to it.
    """
    t, w = tenant_id, workspace_id
    body = canonical_body(format, body)
    asset_id = asset_id or uuid4()
    await session.execute(
        text(
            "INSERT INTO content_assets (id, tenant_id, workspace_id, product_id, channel, format, "
            "status, qa_status, title, created_by_run, created_by_user_id, provenance) VALUES "
            "(:id, :t, :w, :p, :c, :f, 'draft', 'pending', :title, :run, :user, :prov)"
        ),
        {
            "id": asset_id, "t": t, "w": w, "p": product_id, "c": channel, "f": format,
            "title": (title or None) and title[:200], "run": run_id, "user": actor_user_id,
            "prov": provenance[:200] if provenance else None,
        },
    )  # fmt: skip
    version_id = await _insert_version(
        session, t, w, asset_id, 1, (title or None) and title[:200], body, author_type,
        actor_user_id if author_type == "user" else run_id,
    )  # fmt: skip
    await _insert_claims(session, t, w, version_id, claims)
    corpus = await _profile_text(session, t, w, product_id)
    corpus += " " + " ".join(e.quote for c in claims for e in c.evidence)
    report = run_deterministic_qa(
        channel=channel,
        format=format,
        body=body,
        claims=_qa_claims(claims),
        recent=await _recent_bodies(session, t, w, product_id, asset_id),
        evidence_corpus=corpus,
        link_provenance="fail",  # model-written: invented links are a hard failure
    )
    await session.execute(
        text(
            "UPDATE content_assets SET current_version_id = :v WHERE id = :id "
            "AND tenant_id = :t AND workspace_id = :w"
        ),
        {"v": version_id, "id": asset_id, "t": t, "w": w},
    )
    await _write_qa(session, t, w, asset_id, version_id, report)
    await _audit(
        session,
        t,
        w,
        actor_user_id,
        audit_action,
        asset_id,
        f"run:{run_id or asset_id}:{index}",
    )
    return asset_id


async def apply_llm_review(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    concerns: list[str],
) -> None:
    """Merge the advisory review into the current version's QA (warnings only)."""
    async with tenant_transaction(session, tenant_id, workspace_id):
        asset = await _load_asset(session, tenant_id, workspace_id, asset_id, lock=True)
        row = (
            await session.execute(
                text(
                    "SELECT status, checks FROM content_qa_results WHERE version_id = :v "
                    "AND tenant_id = :t AND workspace_id = :w"
                ),
                {"v": asset.current_version_id, "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
        if row is None:
            return
        checks = row.checks if isinstance(row.checks, list) else json.loads(row.checks)
        from app.content.qa import QACheck

        report = QAReport(
            row.status, tuple(QACheck(c["key"], c["status"], c["message"]) for c in checks)
        )
        await _write_qa(
            session,
            tenant_id,
            workspace_id,
            asset_id,
            asset.current_version_id,
            merge_review(report, concerns),
        )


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


# ---------------------------------------------------------------------------- reads
async def list_content(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    product_id: UUID | None,
    status: str | None,
    channel: str | None,
    limit: int,
    cursor: tuple[datetime, UUID] | None,
) -> dict[str, Any]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    "SELECT a.id, a.product_id, a.channel, a.format, a.status, a.title, "
                    "a.qa_status, a.updated_at, a.version, a.provenance, "
                    "left(v.body, 160) AS excerpt "
                    "FROM content_assets a LEFT JOIN content_versions v "
                    "ON v.id = a.current_version_id AND v.tenant_id = a.tenant_id "
                    "AND v.workspace_id = a.workspace_id "
                    "WHERE a.tenant_id = :t AND a.workspace_id = :w "
                    "AND (CAST(:p AS uuid) IS NULL OR a.product_id = :p) "
                    "AND (CAST(:s AS text) IS NULL OR a.status = :s) "
                    "AND (CAST(:c AS text) IS NULL OR a.channel = :c) "
                    "AND (CAST(:cu AS timestamptz) IS NULL OR (a.updated_at, a.id) < (:cu, :ci)) "
                    "ORDER BY a.updated_at DESC, a.id DESC LIMIT :limit"
                ),
                {
                    "t": tenant_id,
                    "w": workspace_id,
                    "p": product_id,
                    "s": status,
                    "c": channel,
                    "cu": cursor[0] if cursor else None,
                    "ci": cursor[1] if cursor else None,
                    "limit": limit + 1,
                },
            )  # fmt: skip
        ).all()
    page = rows[:limit]
    items = [
        {
            "id": r.id, "product_id": r.product_id, "channel": r.channel, "format": r.format,
            "status": r.status, "title": r.title, "excerpt": r.excerpt or "",
            "qa_status": r.qa_status, "updated_at": r.updated_at, "version": r.version,
            "provenance": r.provenance,
        }
        for r in page
    ]  # fmt: skip
    return {
        "items": items,
        "last": (page[-1].updated_at, page[-1].id) if len(rows) > limit else None,
    }


async def _detail(session: AsyncSession, t: UUID, w: UUID, asset_id: UUID) -> dict[str, Any]:
    async with tenant_transaction(session, t, w):
        asset = await _load_asset(session, t, w, asset_id)
        versions = (
            await session.execute(
                text(
                    "SELECT id, number, body, author_type, created_at FROM content_versions "
                    "WHERE asset_id = :a AND tenant_id = :t AND workspace_id = :w "
                    "ORDER BY number DESC"
                ),
                {"a": asset_id, "t": t, "w": w},
            )
        ).all()
        current = next((v for v in versions if v.id == asset.current_version_id), None)
        claim_rows = (
            await _version_claims(session, t, w, asset.current_version_id)
            if asset.current_version_id
            else []
        )
        qa = (
            await session.execute(
                text(
                    "SELECT status, checks FROM content_qa_results WHERE version_id = :v "
                    "AND tenant_id = :t AND workspace_id = :w"
                ),
                {"v": asset.current_version_id, "t": t, "w": w},
            )
        ).one_or_none()
        approvals = (
            await session.execute(
                text(
                    "SELECT decision, actor_display, note, created_at FROM approvals "
                    "WHERE asset_id = :a AND tenant_id = :t AND workspace_id = :w "
                    "ORDER BY created_at, id"
                ),
                {"a": asset_id, "t": t, "w": w},
            )
        ).all()
    claims: dict[UUID, dict[str, Any]] = {}
    for row in claim_rows:
        entry = claims.setdefault(
            row.id, {"id": row.id, "text": row.text, "status": row.status, "evidence": []}
        )
        if row.chunk_id is not None:
            entry["evidence"].append(
                {"chunk_id": row.chunk_id, "source_uri": row.source_uri, "quote": row.quote}
            )
    checks = []
    if qa is not None:
        checks = qa.checks if isinstance(qa.checks, list) else json.loads(qa.checks)
    body = current.body if current else ""
    return {
        "id": asset.id, "product_id": asset.product_id, "channel": asset.channel,
        "format": asset.format, "status": asset.status, "title": asset.title,
        "qa_status": asset.qa_status, "version": asset.version, "body": body,
        "provenance": asset.provenance, "items": content_items(asset.format, body) if body else [],
        "versions": [
            {"id": v.id, "number": v.number, "body": v.body, "author_type": v.author_type,
             "created_at": v.created_at} for v in versions
        ],
        "claims": list(claims.values()),
        "qa": {"status": qa.status if qa else "pending", "checks": checks},
        "approvals": [
            {"decision": a.decision, "actor_display": a.actor_display, "note": a.note,
             "created_at": a.created_at} for a in approvals
        ],
    }  # fmt: skip


async def get_content(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
) -> dict[str, Any]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    return await _detail(session, tenant_id, workspace_id, asset_id)


# ---------------------------------------------------------------------------- mutations
async def edit_content(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    *,
    body: str,
    version: int,
    idempotency_key: str,
    title: str | None = None,
) -> dict[str, Any]:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    t, w = tenant_id, workspace_id
    body = body.strip()
    if not body or len(body) > MAX_BODY_CHARS:
        raise ContentError("invalid_body", 422)
    async with tenant_transaction(session, t, w):
        if await _replayed(session, t, "content.version.created", idempotency_key, asset_id):
            replay = True
        else:
            replay = False
            asset = await _load_asset(session, t, w, asset_id, lock=True)
            if asset.status not in EDITABLE:
                raise ContentError("invalid_state")
            if asset.version != version:
                raise ContentError("version_conflict")
            body = canonical_body(asset.format, body)
            if not body:
                raise ContentError("invalid_body", 422)
            number = (
                await session.execute(
                    text(
                        "SELECT COALESCE(MAX(number), 0) + 1 FROM content_versions "
                        "WHERE asset_id = :a AND tenant_id = :t AND workspace_id = :w"
                    ),
                    {"a": asset_id, "t": t, "w": w},
                )
            ).scalar_one()
            new_title = title if title is not None else asset.title
            version_id = await _insert_version(
                session, t, w, asset_id, number, new_title, body, "user", auth.user_id
            )
            carried: dict[UUID, DraftClaim] = {}
            previous: dict[UUID, tuple[str, str, list[DraftEvidence]]] = {}
            for row in await _version_claims(session, t, w, asset.current_version_id):
                entry = previous.setdefault(row.id, (row.text, row.status, []))
                if row.chunk_id is not None:
                    entry[2].append(DraftEvidence(row.chunk_id, row.source_uri, row.quote))
            lowered = body.casefold()
            for claim_id, (claim_text, status, evidence) in previous.items():
                if claim_text.casefold() in lowered:
                    carried[claim_id] = DraftClaim(claim_text, status, tuple(evidence))
            claims = list(carried.values())
            await _insert_claims(session, t, w, version_id, claims)
            await session.execute(
                text(
                    "UPDATE content_assets SET current_version_id = :v WHERE id = :id "
                    "AND tenant_id = :t AND workspace_id = :w"
                ),
                {"v": version_id, "id": asset_id, "t": t, "w": w},
            )
            corpus = await _profile_text(session, t, w, asset.product_id)
            corpus += " " + " ".join(e.quote for c in claims for e in c.evidence)
            report = run_deterministic_qa(
                channel=asset.channel,
                format=asset.format,
                body=body,
                claims=_qa_claims(claims),
                recent=await _recent_bodies(session, t, w, asset.product_id, asset_id),
                evidence_corpus=corpus,
            )
            await _bump(
                session, t, w, asset, version, "in_review", title=new_title,
                current_version_id=version_id,
            )  # fmt: skip
            await _write_qa(session, t, w, asset_id, version_id, report)
            await _audit(
                session, t, w, auth.user_id, "content.version.created", asset_id, idempotency_key
            )
    _ = replay
    return await _detail(session, t, w, asset_id)


async def _simple_transition(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    *,
    permission: Permission,
    action: str,
    allowed_from: frozenset[str],
    to_status: str,
    version: int,
    idempotency_key: str,
    require_qa: bool = False,
) -> dict[str, Any]:
    auth = await authorize_membership(session, identity, tenant_id, workspace_id, permission)
    t, w = tenant_id, workspace_id
    async with tenant_transaction(session, t, w):
        if not await _replayed(session, t, action, idempotency_key, asset_id):
            asset = await _load_asset(session, t, w, asset_id, lock=True)
            if asset.status not in allowed_from:
                raise ContentError("invalid_state")
            if require_qa and asset.qa_status == "pending":
                raise ContentError("qa_pending")
            await _bump(session, t, w, asset, version, to_status)
            await _audit(session, t, w, auth.user_id, action, asset_id, idempotency_key)
    return await _detail(session, t, w, asset_id)


async def submit_content(session, identity, tenant_id, workspace_id, asset_id, *, version, key):
    return await _simple_transition(
        session, identity, tenant_id, workspace_id, asset_id,
        permission=Permission.WORKSPACE_WRITE, action="content.submitted",
        allowed_from=frozenset({"draft", "rejected"}), to_status="in_review",
        version=version, idempotency_key=key, require_qa=True,
    )  # fmt: skip


async def archive_content(session, identity, tenant_id, workspace_id, asset_id, *, version, key):
    return await _simple_transition(
        session, identity, tenant_id, workspace_id, asset_id,
        permission=Permission.WORKSPACE_WRITE, action="content.archived",
        allowed_from=ARCHIVABLE, to_status="archived", version=version, idempotency_key=key,
    )  # fmt: skip


async def _decide(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    *,
    approve: bool,
    version: int,
    note: str | None,
    idempotency_key: str,
) -> dict[str, Any]:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.CONTENT_APPROVE
    )
    t, w = tenant_id, workspace_id
    action = "content.approved" if approve else "content.rejected"
    denial: ContentError | None = None
    async with tenant_transaction(session, t, w):
        if not await _replayed(session, t, action, idempotency_key, asset_id):
            asset = await _load_asset(session, t, w, asset_id, lock=True)
            if asset.status != "in_review" or asset.current_version_id is None:
                raise ContentError("invalid_state")
            if asset.version != version:
                raise ContentError("version_conflict")
            current = (
                await session.execute(
                    text(
                        "SELECT v.author_type, v.author_id, q.status AS qa_status "
                        "FROM content_versions v LEFT JOIN content_qa_results q "
                        "ON q.version_id = v.id AND q.tenant_id = v.tenant_id "
                        "WHERE v.id = :v AND v.tenant_id = :t AND v.workspace_id = :w"
                    ),
                    {"v": asset.current_version_id, "t": t, "w": w},
                )
            ).one()
            reasons: list[str] = []
            if approve:
                if current.qa_status in (None, "fail"):
                    reasons.append("qa_failed")
                if current.author_type == "user" and current.author_id == auth.user_id:
                    allowed = (
                        await session.execute(
                            text(
                                "SELECT allow_self_approval FROM content_settings "
                                "WHERE tenant_id = :t"
                            ),
                            {"t": t},
                        )
                    ).scalar_one_or_none()
                    if allowed is False:
                        reasons.append("self_approval_denied")
            allow = not reasons
            verdict = "reviewer_approved" if approve else "reviewer_rejected"
            await session.execute(
                text(
                    "INSERT INTO policy_decisions (id, tenant_id, workspace_id, subject_type, "
                    "subject_id, policy_version, decision, reasons) VALUES (:id, :t, :w, "
                    "'content_version', :s, :p, :d, CAST(:r AS jsonb))"
                ),
                {
                    "id": uuid4(), "t": t, "w": w, "s": asset.current_version_id,
                    "p": APPROVAL_POLICY_VERSION, "d": "allow" if allow else "deny",
                    "r": json.dumps(reasons or [verdict]),
                },
            )  # fmt: skip
            if not allow:
                await _audit(
                    session,
                    t,
                    w,
                    auth.user_id,
                    "content.approval_denied",
                    asset_id,
                    idempotency_key,
                )
                denial = ContentError(
                    reasons[0], 403 if reasons[0] == "self_approval_denied" else 409
                )
            else:
                await session.execute(
                    text(
                        "INSERT INTO approvals (id, tenant_id, workspace_id, asset_id, version_id, "
                        "decision, actor_user_id, actor_display, note) VALUES (:id, :t, :w, :a, "
                        ":v, :d, :u, :n, :note)"
                    ),
                    {
                        "id": uuid4(), "t": t, "w": w, "a": asset_id,
                        "v": asset.current_version_id, "d": "approved" if approve else "rejected",
                        "u": auth.user_id, "n": display_name(identity), "note": note,
                    },
                )  # fmt: skip
                await _bump(session, t, w, asset, version, "approved" if approve else "rejected")
                await _audit(session, t, w, auth.user_id, action, asset_id, idempotency_key)
    if denial is not None:
        raise denial
    return await _detail(session, t, w, asset_id)


async def approve_content(
    session, identity, tenant_id, workspace_id, asset_id, *, version, note, key
):
    return await _decide(
        session, identity, tenant_id, workspace_id, asset_id,
        approve=True, version=version, note=note, idempotency_key=key,
    )  # fmt: skip


async def reject_content(
    session, identity, tenant_id, workspace_id, asset_id, *, version, reason, key
):
    return await _decide(
        session, identity, tenant_id, workspace_id, asset_id,
        approve=False, version=version, note=reason, idempotency_key=key,
    )  # fmt: skip


# ---------------------------------------------------------------------------- settings
async def get_content_settings(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID, workspace_id: UUID
) -> dict[str, Any]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    "SELECT allow_self_approval, version FROM content_settings WHERE tenant_id = :t"
                ),
                {"t": tenant_id},
            )
        ).one_or_none()
    return {
        "allow_self_approval": True if row is None else row.allow_self_approval,
        "version": 0 if row is None else row.version,
    }


async def put_content_settings(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    allow_self_approval: bool,
    expected_version: int,
    idempotency_key: str,
) -> dict[str, Any]:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_MANAGE
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        if expected_version == 0:
            row = (
                await session.execute(
                    text(
                        "INSERT INTO content_settings (tenant_id, allow_self_approval) "
                        "VALUES (:t, :v) ON CONFLICT (tenant_id) DO NOTHING RETURNING version"
                    ),
                    {"t": tenant_id, "v": allow_self_approval},
                )
            ).one_or_none()
        else:
            row = (
                await session.execute(
                    text(
                        "UPDATE content_settings SET allow_self_approval = :v, "
                        "version = version + 1, updated_at = now() "
                        "WHERE tenant_id = :t AND version = :e RETURNING version"
                    ),
                    {"t": tenant_id, "v": allow_self_approval, "e": expected_version},
                )
            ).one_or_none()
        if row is None:
            raise ContentError("version_conflict")
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=auth.user_id,
            action="content_settings.updated",
            resource_type="content_settings",
            resource_id=tenant_id,
            idempotency_key=idempotency_key,
        )
    return {"allow_self_approval": allow_self_approval, "version": row.version}


# ---------------------------------------------------------------------------- publishing hand-off
async def get_publishable_version(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, asset_id: UUID
) -> PublishableContent:
    """Return the content that may be published or raise ``NotPublishableError``.

    Requires status ``approved`` (or ``scheduled`` for the fire-time re-check), an approval
    recorded for the current version, and QA other than ``fail``. Opens its own transaction.
    """
    async with tenant_transaction(session, tenant_id, workspace_id):
        try:
            asset = await _load_asset(session, tenant_id, workspace_id, asset_id)
        except ContentError as exc:
            raise NotPublishableError("content_not_found") from exc
        if asset.status not in {"approved", "scheduled"} or asset.current_version_id is None:
            raise NotPublishableError("not_approved")
        row = (
            await session.execute(
                text(
                    "SELECT v.body, q.status AS qa_status, EXISTS (SELECT 1 FROM approvals ap "
                    "WHERE ap.version_id = v.id AND ap.tenant_id = v.tenant_id "
                    "AND ap.decision = 'approved') AS approved FROM content_versions v "
                    "LEFT JOIN content_qa_results q ON q.version_id = v.id "
                    "AND q.tenant_id = v.tenant_id WHERE v.id = :v AND v.tenant_id = :t "
                    "AND v.workspace_id = :w"
                ),
                {"v": asset.current_version_id, "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
    if row is None or not row.approved:
        raise NotPublishableError("version_not_approved")
    if row.qa_status in (None, "fail"):
        raise NotPublishableError("qa_failed")
    return PublishableContent(
        asset.id,
        asset.current_version_id,
        asset.channel,
        asset.format,
        row.body,
        content_items(asset.format, row.body),
    )


async def _publication_transition(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    version_id: UUID,
    *,
    allowed_from: frozenset[str],
    to_status: str,
    action: str,
    actor_user_id: UUID,
    idempotency_key: str,
    column: str,
) -> None:
    t, w = tenant_id, workspace_id
    async with tenant_transaction(session, t, w):
        if await _replayed(session, t, action, idempotency_key, asset_id):
            return
        asset = await _load_asset(session, t, w, asset_id, lock=True)
        if asset.current_version_id != version_id:
            raise NotPublishableError("stale_version")
        if asset.status not in allowed_from:
            raise NotPublishableError("invalid_state")
        await _bump(session, t, w, asset, asset.version, to_status)
        await session.execute(
            text(
                f"UPDATE content_assets SET {column} = now() WHERE id = :id "  # noqa: S608
                f"AND tenant_id = :t AND workspace_id = :w"
            ),
            {"id": asset_id, "t": t, "w": w},
        )
        await _audit(session, t, w, actor_user_id, action, asset_id, idempotency_key)


async def mark_scheduled(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    version_id: UUID,
    *,
    actor_user_id: UUID,
    idempotency_key: str,
) -> None:
    await _publication_transition(
        session, tenant_id, workspace_id, asset_id, version_id,
        allowed_from=frozenset({"approved"}), to_status="scheduled", action="content.scheduled",
        actor_user_id=actor_user_id, idempotency_key=idempotency_key, column="scheduled_at",
    )  # fmt: skip


async def mark_published(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    version_id: UUID,
    *,
    actor_user_id: UUID,
    idempotency_key: str,
) -> None:
    await _publication_transition(
        session, tenant_id, workspace_id, asset_id, version_id,
        allowed_from=frozenset({"approved", "scheduled"}), to_status="published",
        action="content.published", actor_user_id=actor_user_id,
        idempotency_key=idempotency_key, column="published_at",
    )  # fmt: skip


# ---------------------------------------------------------------------------- automation hand-off
SYSTEM_AUTOPILOT = "system:autopilot"
AUTOPILOT_POLICY_VERSION = "campaign-autopilot/2026.12-v1"


async def system_submit_for_review(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    *,
    actor_user_id: UUID,
    key: str,
) -> None:
    """Move a draft with finished, non-failing QA to ``in_review`` for the campaign automation.

    The caller (campaign cycle) has already authorized the accountable user and policy.
    """
    t, w = tenant_id, workspace_id
    async with tenant_transaction(session, t, w):
        if await _replayed(session, t, "content.submitted", key, asset_id):
            return
        asset = await _load_asset(session, t, w, asset_id, lock=True)
        if asset.status not in {"draft", "rejected"}:
            raise ContentError("invalid_state")
        if asset.qa_status in ("pending", "fail"):
            raise ContentError("qa_not_submittable")
        await _bump(session, t, w, asset, asset.version, "in_review")
        await _audit(session, t, w, actor_user_id, "content.submitted", asset_id, key)


async def autopilot_approve(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    asset_id: UUID,
    *,
    accountable_user_id: UUID,
    reasons: list[str],
    key: str,
) -> None:
    """Record an automation approval as actor ``system:autopilot`` with a policy decision.

    The caller evaluates the autopilot policy; this still re-checks QA is not failing and that
    the asset is in review, so it can never approve failed content.
    """
    t, w = tenant_id, workspace_id
    async with tenant_transaction(session, t, w):
        if await _replayed(session, t, "content.approved", key, asset_id):
            return
        asset = await _load_asset(session, t, w, asset_id, lock=True)
        if asset.status != "in_review" or asset.current_version_id is None:
            raise ContentError("invalid_state")
        if asset.qa_status in (None, "pending", "fail"):
            raise ContentError("qa_failed")
        await session.execute(
            text(
                "INSERT INTO policy_decisions (id, tenant_id, workspace_id, subject_type, "
                "subject_id, policy_version, decision, reasons) VALUES (:id, :t, :w, "
                "'content_version', :s, :p, 'allow', CAST(:r AS jsonb))"
            ),
            {
                "id": uuid4(), "t": t, "w": w, "s": asset.current_version_id,
                "p": AUTOPILOT_POLICY_VERSION, "r": json.dumps(reasons),
            },
        )  # fmt: skip
        await session.execute(
            text(
                "INSERT INTO approvals (id, tenant_id, workspace_id, asset_id, version_id, "
                "decision, actor_user_id, actor_display, note) VALUES (:id, :t, :w, :a, :v, "
                "'approved', :u, :n, 'automated approval under the campaign autopilot policy')"
            ),
            {
                "id": uuid4(), "t": t, "w": w, "a": asset_id, "v": asset.current_version_id,
                "u": accountable_user_id, "n": SYSTEM_AUTOPILOT,
            },
        )  # fmt: skip
        await _bump(session, t, w, asset, asset.version, "approved")
        await _audit(session, t, w, accountable_user_id, "content.approved", asset_id, key)


async def record_policy_denial(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    version_id: UUID,
    reasons: list[str],
) -> None:
    """Record one autopilot ``deny`` decision per (version, reasons); replays are absorbed."""
    t, w = tenant_id, workspace_id
    async with tenant_transaction(session, t, w):
        exists = (
            await session.execute(
                text(
                    "SELECT 1 FROM policy_decisions WHERE tenant_id = :t AND subject_id = :s "
                    "AND policy_version = :p AND decision = 'deny' AND reasons = CAST(:r AS jsonb)"
                ),
                {"t": t, "s": version_id, "p": AUTOPILOT_POLICY_VERSION, "r": json.dumps(reasons)},
            )
        ).first()
        if exists is None:
            await session.execute(
                text(
                    "INSERT INTO policy_decisions (id, tenant_id, workspace_id, subject_type, "
                    "subject_id, policy_version, decision, reasons) VALUES (:id, :t, :w, "
                    "'content_version', :s, :p, 'deny', CAST(:r AS jsonb))"
                ),
                {
                    "id": uuid4(), "t": t, "w": w, "s": version_id,
                    "p": AUTOPILOT_POLICY_VERSION, "r": json.dumps(reasons),
                },
            )  # fmt: skip


__all__ = ["QAPolicy"]
