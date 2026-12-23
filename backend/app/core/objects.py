# ruff: noqa: S608 - interpolated SQL fragments are module constants, never user input
"""Tenant-scoped stored objects: registration, upload completion, scanning and gated serving.

An object is unservable until ``scan_status == 'clean'``. Anything else (pending, infected,
error, unknown) is refused, so a scanner outage fails closed. Bytes are metered against the
``storage.bytes`` entitlement through the entitlement kernel.
"""

import hashlib
import hmac
import re
from dataclasses import dataclass
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.config import Settings
from app.core.entitlements import (
    IdempotencyConflictError,
    commit_reservation,
    reserve_quota,
)
from app.core.malware import MalwareScanner
from app.core.storage import (
    PresignedRequest,
    PresignUnsupportedError,
    StoragePort,
    new_object_key,
    validate_object_key,
)
from app.core.tenancy import tenant_transaction
from app.models import ScanStatus

STORAGE_ENTITLEMENT = "storage.bytes"
_SHA256 = re.compile(r"[0-9a-f]{64}")
_COLUMNS = (
    "id, tenant_id, workspace_id, object_key, display_name, content_type, size_bytes, "
    "sha256, scan_status, uploaded_at, expected_sha256"
)


class ObjectError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class RegisteredObject:
    id: UUID
    object_key: str
    content_type: str
    size_bytes: int
    scan_status: str
    upload: PresignedRequest | None
    idempotent_replay: bool


@dataclass(frozen=True)
class ObjectRecord:
    id: UUID
    tenant_id: UUID
    workspace_id: UUID
    object_key: str
    display_name: str | None
    content_type: str
    size_bytes: int
    sha256: str | None
    scan_status: str


def normalize_content_type(value: str) -> str:
    return value.split(";", 1)[0].strip().lower()


def _record(row) -> ObjectRecord:
    return ObjectRecord(
        row.id, row.tenant_id, row.workspace_id, row.object_key, row.display_name,
        row.content_type, row.size_bytes, row.sha256, row.scan_status,
    )  # fmt: skip


def _display_name(value: str | None) -> str | None:
    """Metadata only; never used in a path. Strips directories and control characters."""
    if not value:
        return None
    name = value.replace("\\", "/").rsplit("/", 1)[-1]
    name = "".join(ch for ch in name if ch.isprintable()).strip()
    return name[:200] or None


async def _find(session: AsyncSession, tenant_id: UUID, workspace_id: UUID, where: str, **params):
    async with tenant_transaction(session, tenant_id, workspace_id):
        return (
            await session.execute(
                text(
                    f"SELECT {_COLUMNS} FROM stored_objects WHERE tenant_id = :tenant_id "
                    f"AND workspace_id = :workspace_id AND {where}"
                ),
                {"tenant_id": tenant_id, "workspace_id": workspace_id, **params},
            )
        ).one_or_none()


async def register_object(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    settings: Settings,
    storage: StoragePort,
    content_type: str,
    size_bytes: int,
    display_name: str | None,
    idempotency_key: str,
    presign_upload: bool = False,
    expected_sha256: str | None = None,
) -> RegisteredObject:
    """Validate, reserve quota and create the pending row (idempotent per tenant key)."""
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    content_type = normalize_content_type(content_type)
    if content_type not in {c.lower() for c in settings.storage_allowed_content_types}:
        raise ObjectError("content_type_not_allowed")
    if not 0 < size_bytes <= settings.storage_max_object_bytes:
        raise ObjectError("object_size_not_allowed")
    if expected_sha256 is not None:
        expected_sha256 = expected_sha256.strip().lower()
        if not _SHA256.fullmatch(expected_sha256):
            raise ObjectError("invalid_checksum")

    existing = await _find(
        session, tenant_id, workspace_id, "idempotency_key = :key", key=idempotency_key
    )
    if existing is not None:
        if (existing.content_type, existing.size_bytes) != (content_type, size_bytes):
            raise IdempotencyConflictError
        return RegisteredObject(
            existing.id, existing.object_key, content_type, size_bytes, existing.scan_status,
            None, True,
        )  # fmt: skip

    await reserve_quota(
        session, tenant_id, workspace_id, STORAGE_ENTITLEMENT, size_bytes,
        _reservation_key(idempotency_key),
    )  # fmt: skip
    object_id, key = uuid4(), new_object_key(tenant_id, workspace_id)
    try:
        async with tenant_transaction(session, tenant_id, workspace_id):
            await session.execute(
                text(
                    "INSERT INTO stored_objects (id, tenant_id, workspace_id, object_key, "
                    "display_name, content_type, size_bytes, idempotency_key, created_by, "
                    "expected_sha256) "
                    "VALUES (:id, :tenant_id, :workspace_id, :key, :name, :content_type, "
                    ":size, :idempotency_key, :user_id, :expected)"
                ),
                {
                    "id": object_id, "tenant_id": tenant_id, "workspace_id": workspace_id,
                    "key": key, "name": _display_name(display_name),
                    "content_type": content_type, "size": size_bytes,
                    "idempotency_key": idempotency_key, "user_id": auth.user_id,
                    "expected": expected_sha256,
                },
            )  # fmt: skip
            await write_audit_event(
                session, tenant_id=tenant_id, workspace_id=workspace_id,
                actor_user_id=auth.user_id, action="object.registered",
                resource_type="stored_object", resource_id=object_id,
                idempotency_key=idempotency_key,
            )  # fmt: skip
    except IntegrityError as exc:
        raise ObjectError("object_conflict") from exc

    upload = None
    if presign_upload:
        try:
            upload = await storage.presign_put(
                key, settings.storage_presign_put_ttl_seconds, content_type, size_bytes,
                expected_sha256,
            )  # fmt: skip
        except PresignUnsupportedError:
            upload = None
    return RegisteredObject(object_id, key, content_type, size_bytes, "pending", upload, False)


async def upload_object_bytes(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    object_id: UUID,
    data: bytes,
    *,
    settings: Settings,
    storage: StoragePort,
    scanner: MalwareScanner,
) -> ObjectRecord:
    """Server-side upload of a registered object, followed by completion and scanning."""
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    row = await _require(session, tenant_id, workspace_id, object_id)
    if row.scan_status != ScanStatus.PENDING.value:
        # A scanned object is immutable: overwriting it would bypass the malware verdict.
        raise ObjectError("object_conflict")
    if len(data) != row.size_bytes:
        raise ObjectError("size_mismatch")
    await storage.put(
        validate_object_key(row.object_key, tenant_id, workspace_id), data, row.content_type
    )
    return await complete_upload(
        session, identity, tenant_id, workspace_id, object_id,
        settings=settings, storage=storage, scanner=scanner,
    )  # fmt: skip


async def complete_upload(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    object_id: UUID,
    *,
    settings: Settings,
    storage: StoragePort,
    scanner: MalwareScanner,
) -> ObjectRecord:
    """Verify size and checksum from storage, commit metering, scan and record the verdict."""
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    row = await _require(session, tenant_id, workspace_id, object_id)
    if row.scan_status != ScanStatus.PENDING.value:
        return _record(row)  # idempotent replay of a finished scan
    key = validate_object_key(row.object_key, tenant_id, workspace_id)
    if not await storage.exists(key):
        raise ObjectError("upload_missing")
    data = await storage.get(key, max_bytes=settings.storage_max_object_bytes)
    if len(data) != row.size_bytes:
        await storage.delete(key)
        raise ObjectError("size_mismatch")
    digest = hashlib.sha256(data).hexdigest()
    if row.expected_sha256 and not hmac.compare_digest(digest, row.expected_sha256):
        await storage.delete(key)
        raise ObjectError("checksum_mismatch")

    idempotency_key = await _idempotency_key(session, tenant_id, workspace_id, object_id)
    reservation = await reserve_quota(
        session, tenant_id, workspace_id, STORAGE_ENTITLEMENT, row.size_bytes,
        _reservation_key(idempotency_key),
    )  # fmt: skip
    await commit_reservation(session, tenant_id, workspace_id, reservation.reservation_id)

    verdict = await scanner.scan(data)
    if verdict.status is ScanStatus.INFECTED:
        await storage.delete(key)
    elif verdict.status is ScanStatus.CLEAN:
        # A presigned PUT may have replaced the bytes while they were being scanned: never
        # promote bytes that are not the bytes that were scanned.
        after = await storage.get(key, max_bytes=settings.storage_max_object_bytes)
        if hashlib.sha256(after).hexdigest() != digest:
            await storage.delete(key)
            raise ObjectError("checksum_mismatch")
    async with tenant_transaction(session, tenant_id, workspace_id):
        updated = (
            await session.execute(
                text(
                    "UPDATE stored_objects SET sha256 = :sha, uploaded_at = now(), "
                    "scan_status = :status, scan_signature = :signature, scanned_at = now(), "
                    f"updated_at = now() WHERE id = :id RETURNING {_COLUMNS}"
                ),
                {
                    "sha": digest,
                    "status": verdict.status.value,
                    "signature": verdict.signature,
                    "id": object_id,
                },
            )  # fmt: skip
        ).one()
        await write_audit_event(
            session, tenant_id=tenant_id, workspace_id=workspace_id,
            actor_user_id=auth.user_id, action=f"object.scan_{verdict.status.value}",
            resource_type="stored_object", resource_id=object_id,
            idempotency_key=f"scan:{object_id}",
        )  # fmt: skip
    return _record(updated)


async def get_servable_object(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    object_id: UUID,
) -> ObjectRecord:
    """Return the record only if it is clean and uploaded; otherwise refuse."""
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    row = await _find(session, tenant_id, workspace_id, "id = :id", id=object_id)
    if row is None:
        raise ObjectError("object_not_found")
    if row.scan_status != ScanStatus.CLEAN.value or row.uploaded_at is None or not row.sha256:
        raise ObjectError("object_not_servable")
    return _record(row)


async def presign_download(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    object_id: UUID,
    *,
    settings: Settings,
    storage: StoragePort,
) -> PresignedRequest:
    record = await get_servable_object(session, identity, tenant_id, workspace_id, object_id)
    key = validate_object_key(record.object_key, tenant_id, workspace_id)
    # Presigned PUT URLs cannot be revoked, so the bytes must still be the scanned bytes.
    data = await storage.get(key, max_bytes=settings.storage_max_object_bytes)
    if len(data) != record.size_bytes or not hmac.compare_digest(
        hashlib.sha256(data).hexdigest(), record.sha256 or ""
    ):
        raise ObjectError("checksum_mismatch")
    return await storage.presign_get(key, settings.storage_presign_ttl_seconds)


async def read_object(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    object_id: UUID,
    *,
    settings: Settings,
    storage: StoragePort,
) -> tuple[ObjectRecord, bytes]:
    """Direct read for adapters without presigning (local); verifies the stored checksum."""
    record = await get_servable_object(session, identity, tenant_id, workspace_id, object_id)
    key = validate_object_key(record.object_key, tenant_id, workspace_id)
    data = await storage.get(key, max_bytes=settings.storage_max_object_bytes)
    if hashlib.sha256(data).hexdigest() != record.sha256:
        raise ObjectError("checksum_mismatch")
    return record, data


async def _require(session: AsyncSession, tenant_id: UUID, workspace_id: UUID, object_id: UUID):
    row = await _find(session, tenant_id, workspace_id, "id = :id", id=object_id)
    if row is None:
        raise ObjectError("object_not_found")
    return row


async def _idempotency_key(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, object_id: UUID
) -> str:
    async with tenant_transaction(session, tenant_id, workspace_id):
        return (
            await session.execute(
                text("SELECT idempotency_key FROM stored_objects WHERE id = :id"),
                {"id": object_id},
            )
        ).scalar_one()


def _reservation_key(idempotency_key: str) -> str:
    return f"storage:object:{idempotency_key}"
