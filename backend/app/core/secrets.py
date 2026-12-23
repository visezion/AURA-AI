"""Envelope-encrypted secret store (ADR-014, interim decision).

Each secret gets a random 256-bit data key (DEK). The payload is sealed with AES-256-GCM under
the DEK; the DEK is wrapped with AES-256-GCM under a master key chosen by ``key_id``. Both
seals bind AAD = tenant id + secret id + purpose, so a ciphertext copied to another row,
tenant or purpose fails authentication.

Master keys come from ``AURA_SECRETS_MASTER_KEYS`` (JSON map key_id -> base64 32 bytes) and
``AURA_SECRETS_ACTIVE_KEY_ID``. Rotation: add a new key, make it active, run
``python -m app.cli rotate-secrets``, then retire the old key.

Secrets are never exposed over HTTP, logged or audited; ``get_secret`` is internal only.

Vault/KMS port: implement :class:`KeyWrapper` (``wrap``/``unwrap`` of the DEK, identified by
``key_id``) against Vault Transit or a cloud KMS and pass it to :class:`SecretStore`. Nothing
else changes because only the DEK wrapping is delegated.
"""

import base64
import binascii
import json
import logging
import os
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Protocol
from uuid import UUID, uuid4

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings

logger = logging.getLogger("aura.secrets")

NONCE_BYTES = 12
KEY_BYTES = 32
MAX_SECRET_BYTES = 16 * 1024
_EPHEMERAL_KEY_ID = "ephemeral-dev"


class SecretStoreError(Exception):
    """Opaque secret-store failure; the message never contains secret material."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


def build_aad(tenant_id: UUID, secret_id: UUID, purpose: str) -> bytes:
    return f"aura-secret:v1|{tenant_id}|{secret_id}|{purpose}".encode()


class KeyWrapper(Protocol):
    """Port for the DEK-wrapping backend (local master keys today; Vault/KMS later)."""

    @property
    def active_key_id(self) -> str: ...

    def wrap(self, key_id: str, dek: bytes, aad: bytes) -> bytes: ...

    def unwrap(self, key_id: str, wrapped: bytes, aad: bytes) -> bytes: ...


class LocalKeyWrapper:
    def __init__(self, keys: dict[str, bytes], active_key_id: str) -> None:
        if active_key_id not in keys:
            raise SecretStoreError("active_key_missing")
        for value in keys.values():
            if len(value) != KEY_BYTES:
                raise SecretStoreError("master_key_invalid")
        self._keys = dict(keys)
        self._active = active_key_id

    @property
    def active_key_id(self) -> str:
        return self._active

    def _key(self, key_id: str) -> AESGCM:
        try:
            return AESGCM(self._keys[key_id])
        except KeyError as exc:
            raise SecretStoreError("master_key_unknown") from exc

    def derive_subkey(self, key_id: str, purpose: str) -> bytes:
        """HKDF-SHA256 sub-key for a non-encryption purpose (for example token HMACs)."""
        try:
            master = self._keys[key_id]
        except KeyError as exc:
            raise SecretStoreError("master_key_unknown") from exc
        return HKDF(
            algorithm=hashes.SHA256(), length=KEY_BYTES, salt=None,
            info=f"aura-subkey:v1|{purpose}".encode(),
        ).derive(master)  # fmt: skip

    def wrap(self, key_id: str, dek: bytes, aad: bytes) -> bytes:
        nonce = os.urandom(NONCE_BYTES)
        return nonce + self._key(key_id).encrypt(nonce, dek, aad)

    def unwrap(self, key_id: str, wrapped: bytes, aad: bytes) -> bytes:
        try:
            return self._key(key_id).decrypt(wrapped[:NONCE_BYTES], wrapped[NONCE_BYTES:], aad)
        except InvalidTag as exc:
            raise SecretStoreError("secret_integrity_failed") from exc


_ephemeral: LocalKeyWrapper | None = None


def wrapper_from_settings(settings: Settings | None = None) -> LocalKeyWrapper:
    """Build the key ring; fail closed in production when keys are absent or malformed."""
    global _ephemeral  # noqa: PLW0603 - process-local dev key
    settings = settings or get_settings()
    raw = settings.secrets_master_keys.get_secret_value() if settings.secrets_master_keys else ""
    if not raw.strip():
        if settings.environment == "production":
            raise SecretStoreError("secret_store_unconfigured")
        if _ephemeral is None:
            logger.critical(
                "AURA_SECRETS_MASTER_KEYS is not set: using an EPHEMERAL in-memory key. Secrets "
                "will be unreadable after restart and by other processes. Development only."
            )
            _ephemeral = LocalKeyWrapper(
                {_EPHEMERAL_KEY_ID: os.urandom(KEY_BYTES)}, _EPHEMERAL_KEY_ID
            )
        return _ephemeral
    try:
        decoded = {
            str(key_id): base64.b64decode(value, validate=True)
            for key_id, value in json.loads(raw).items()
        }
    except (ValueError, AttributeError, binascii.Error) as exc:
        raise SecretStoreError("master_keys_malformed") from exc
    active = settings.secrets_active_key_id or None
    if active is None and len(decoded) == 1:
        active = next(iter(decoded))
    if active is None:
        raise SecretStoreError("active_key_missing")
    return LocalKeyWrapper(decoded, active)


@dataclass(frozen=True)
class _Sealed:
    key_id: str
    nonce: bytes
    ciphertext: bytes
    wrapped_dek: bytes


class SecretStore:
    """All methods run inside the caller's open tenant transaction (RLS context set)."""

    def __init__(self, wrapper: KeyWrapper | None = None) -> None:
        self._wrapper = wrapper

    @property
    def wrapper(self) -> KeyWrapper:
        if self._wrapper is None:
            self._wrapper = wrapper_from_settings()
        return self._wrapper

    def seal(self, tenant_id: UUID, secret_id: UUID, purpose: str, plaintext: bytes) -> _Sealed:
        if not plaintext or len(plaintext) > MAX_SECRET_BYTES:
            raise SecretStoreError("secret_size_invalid")
        aad = build_aad(tenant_id, secret_id, purpose)
        dek = AESGCM.generate_key(bit_length=256)
        nonce = os.urandom(NONCE_BYTES)
        ciphertext = AESGCM(dek).encrypt(nonce, plaintext, aad)
        key_id = self.wrapper.active_key_id
        return _Sealed(key_id, nonce, ciphertext, self.wrapper.wrap(key_id, dek, aad))

    def open(self, tenant_id: UUID, secret_id: UUID, purpose: str, row: _Sealed) -> bytes:
        aad = build_aad(tenant_id, secret_id, purpose)
        dek = self.wrapper.unwrap(row.key_id, bytes(row.wrapped_dek), aad)
        try:
            return AESGCM(dek).decrypt(bytes(row.nonce), bytes(row.ciphertext), aad)
        except InvalidTag as exc:
            raise SecretStoreError("secret_integrity_failed") from exc

    async def put_secret(
        self,
        session: AsyncSession,
        tenant_id: UUID,
        workspace_id: UUID,
        purpose: str,
        plaintext: bytes | str,
        *,
        secret_id: UUID | None = None,
    ) -> UUID:
        """Create a secret, or replace the payload of ``secret_id`` (re-sealed, key re-chosen)."""
        data = plaintext.encode() if isinstance(plaintext, str) else plaintext
        new_id = secret_id or uuid4()
        sealed = self.seal(tenant_id, new_id, purpose, data)
        params = {
            "id": new_id,
            "tenant_id": tenant_id,
            "workspace_id": workspace_id,
            "purpose": purpose,
            "key_id": sealed.key_id,
            "nonce": sealed.nonce,
            "ciphertext": sealed.ciphertext,
            "wrapped_dek": sealed.wrapped_dek,
        }
        if secret_id is None:
            await session.execute(
                text(
                    "INSERT INTO encrypted_secrets (id, tenant_id, workspace_id, purpose, "
                    "key_id, nonce, ciphertext, wrapped_dek) VALUES (:id, :tenant_id, "
                    ":workspace_id, :purpose, :key_id, :nonce, :ciphertext, :wrapped_dek)"
                ),
                params,
            )
        else:
            result = await session.execute(
                text(
                    "UPDATE encrypted_secrets SET key_id = :key_id, nonce = :nonce, "
                    "ciphertext = :ciphertext, wrapped_dek = :wrapped_dek, rotated_at = now() "
                    "WHERE id = :id AND tenant_id = :tenant_id AND purpose = :purpose"
                ),
                params,
            )
            if result.rowcount != 1:
                raise SecretStoreError("secret_not_found")
        return new_id

    async def get_secret(
        self, session: AsyncSession, tenant_id: UUID, secret_id: UUID, purpose: str
    ) -> bytes:
        """Internal only. The caller states the purpose it expects; a mismatch fails closed."""
        row = (
            await session.execute(
                text(
                    "SELECT key_id, nonce, ciphertext, wrapped_dek FROM encrypted_secrets "
                    "WHERE id = :id AND tenant_id = :tenant_id AND purpose = :purpose"
                ),
                {"id": secret_id, "tenant_id": tenant_id, "purpose": purpose},
            )
        ).one_or_none()
        if row is None:
            raise SecretStoreError("secret_not_found")
        return self.open(
            tenant_id,
            secret_id,
            purpose,
            _Sealed(row.key_id, row.nonce, row.ciphertext, row.wrapped_dek),
        )

    async def get_json(
        self, session: AsyncSession, tenant_id: UUID, secret_id: UUID, purpose: str
    ) -> dict[str, str]:
        return json.loads(await self.get_secret(session, tenant_id, secret_id, purpose))

    async def delete_secret(self, session: AsyncSession, tenant_id: UUID, secret_id: UUID) -> None:
        await session.execute(
            text("DELETE FROM encrypted_secrets WHERE id = :id AND tenant_id = :t"),
            {"id": secret_id, "t": tenant_id},
        )


async def rewrap_all(
    session: AsyncSession, store: SecretStore, key_id: str, *, batch: int = 200
) -> int:
    """Re-wrap every DEK under ``key_id`` (payload ciphertext is untouched).

    Needs the owner/migration database role, which carries an explicit cross-tenant policy on
    ``encrypted_secrets``; the runtime role can never do this. Idempotent and resumable.
    """
    wrapper = store.wrapper
    done = 0
    while True:
        rows = (
            await session.execute(
                text(
                    "SELECT id, tenant_id, purpose, key_id, wrapped_dek FROM encrypted_secrets "
                    "WHERE key_id <> :key_id ORDER BY id LIMIT :batch FOR UPDATE SKIP LOCKED"
                ),
                {"key_id": key_id, "batch": batch},
            )
        ).all()
        if not rows:
            return done
        for row in rows:
            aad = build_aad(row.tenant_id, row.id, row.purpose)
            dek = wrapper.unwrap(row.key_id, bytes(row.wrapped_dek), aad)
            await session.execute(
                text(
                    "UPDATE encrypted_secrets SET key_id = :key_id, wrapped_dek = :wrapped, "
                    "rotated_at = :now WHERE id = :id"
                ),
                {
                    "key_id": key_id,
                    "wrapped": wrapper.wrap(key_id, dek, aad),
                    "now": datetime.now(UTC),
                    "id": row.id,
                },
            )
            done += 1
