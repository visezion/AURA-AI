"""Object storage port (ADR-022) with local-filesystem and S3-compatible adapters.

Object keys are always server generated (``t/{tenant}/w/{workspace}/o/{random}``); user input
never becomes part of a path or key. Adapters re-validate every key so a bug elsewhere cannot
turn into path traversal or cross-tenant access.
"""

import asyncio
import base64
import re
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol
from uuid import UUID, uuid4

from app.core.config import Settings

_UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
OBJECT_KEY = re.compile(rf"^t/({_UUID})/w/({_UUID})/o/[0-9a-f]{{32}}$")
PREFIX = re.compile(rf"^t/{_UUID}(/w/{_UUID})?/$")


class StorageError(Exception):
    pass


class InvalidObjectKeyError(StorageError):
    pass


class ObjectTooLargeError(StorageError):
    pass


class PresignUnsupportedError(StorageError):
    pass


@dataclass(frozen=True)
class PresignedRequest:
    url: str
    method: str
    headers: dict[str, str]
    expires_in: int


def new_object_key(tenant_id: UUID, workspace_id: UUID) -> str:
    return f"t/{tenant_id}/w/{workspace_id}/o/{uuid4().hex}"


def validate_object_key(
    key: str, tenant_id: UUID | None = None, workspace_id: UUID | None = None
) -> str:
    match = OBJECT_KEY.fullmatch(key)
    if match is None:
        raise InvalidObjectKeyError("invalid object key")
    if tenant_id is not None and match.group(1) != str(tenant_id):
        raise InvalidObjectKeyError("object key outside tenant scope")
    if workspace_id is not None and match.group(2) != str(workspace_id):
        raise InvalidObjectKeyError("object key outside workspace scope")
    return key


def tenant_prefix(tenant_id: UUID) -> str:
    return f"t/{tenant_id}/"


class StoragePort(Protocol):
    async def put(self, key: str, data: bytes, content_type: str) -> None: ...
    async def get(self, key: str, *, max_bytes: int) -> bytes: ...
    async def exists(self, key: str) -> bool: ...
    async def delete(self, key: str) -> None: ...
    async def delete_prefix(self, prefix: str) -> None: ...
    async def presign_get(self, key: str, ttl_seconds: int) -> PresignedRequest: ...
    async def presign_put(
        self,
        key: str,
        ttl_seconds: int,
        content_type: str,
        size_bytes: int,
        sha256_hex: str | None = None,
    ) -> PresignedRequest: ...


class LocalFilesystemStorage:
    """Development and single-host self-hosted adapter. No presigned URLs: the API serves bytes."""

    def __init__(self, root: str | Path) -> None:
        self.root = Path(root).resolve()

    def _path(self, key: str) -> Path:
        validate_object_key(key)
        path = (self.root / key).resolve()
        if not path.is_relative_to(self.root):
            raise InvalidObjectKeyError("invalid object key")
        return path

    async def put(self, key: str, data: bytes, content_type: str) -> None:
        path = self._path(key)

        def write() -> None:
            path.parent.mkdir(parents=True, exist_ok=True)
            temporary = path.with_suffix(".part")
            temporary.write_bytes(data)
            temporary.replace(path)

        await asyncio.to_thread(write)

    async def get(self, key: str, *, max_bytes: int) -> bytes:
        path = self._path(key)

        def read() -> bytes:
            if path.stat().st_size > max_bytes:
                raise ObjectTooLargeError("stored object exceeds the size limit")
            return path.read_bytes()

        return await asyncio.to_thread(read)

    async def exists(self, key: str) -> bool:
        return await asyncio.to_thread(self._path(key).is_file)

    async def delete(self, key: str) -> None:
        await asyncio.to_thread(self._path(key).unlink, True)

    async def delete_prefix(self, prefix: str) -> None:
        if not PREFIX.fullmatch(prefix):
            raise InvalidObjectKeyError("invalid prefix")
        path = (self.root / prefix).resolve()
        if path.is_relative_to(self.root) and path != self.root:
            await asyncio.to_thread(shutil.rmtree, path, True)

    async def presign_get(self, key: str, ttl_seconds: int) -> PresignedRequest:
        raise PresignUnsupportedError("local storage does not issue presigned URLs")

    async def presign_put(
        self,
        key: str,
        ttl_seconds: int,
        content_type: str,
        size_bytes: int,
        sha256_hex: str | None = None,
    ) -> PresignedRequest:
        raise PresignUnsupportedError("local storage does not issue presigned URLs")


class S3Storage:
    """S3-compatible adapter (SeaweedFS, Garage, AWS S3, ...). boto3 is synchronous, so every
    call runs in a worker thread."""

    def __init__(self, settings: Settings, client: Any = None) -> None:
        if not settings.s3_bucket:
            raise StorageError("S3 bucket is not configured")
        self.bucket = settings.s3_bucket
        self._settings = settings
        self._client = client

    def _s3(self) -> Any:
        if self._client is None:
            import boto3
            from botocore.config import Config

            settings = self._settings
            assert settings.s3_access_key_id and settings.s3_secret_access_key
            self._client = boto3.client(
                "s3",
                endpoint_url=settings.s3_endpoint_url,
                region_name=settings.s3_region,
                aws_access_key_id=settings.s3_access_key_id.get_secret_value(),
                aws_secret_access_key=settings.s3_secret_access_key.get_secret_value(),
                config=Config(
                    signature_version="s3v4",
                    s3={"addressing_style": settings.s3_addressing_style},
                    retries={"max_attempts": 3, "mode": "standard"},
                    connect_timeout=5,
                    read_timeout=30,
                ),
            )
        return self._client

    async def put(self, key: str, data: bytes, content_type: str) -> None:
        validate_object_key(key)
        await asyncio.to_thread(
            self._s3().put_object, Bucket=self.bucket, Key=key, Body=data, ContentType=content_type
        )

    async def get(self, key: str, *, max_bytes: int) -> bytes:
        validate_object_key(key)

        def read() -> bytes:
            response = self._s3().get_object(Bucket=self.bucket, Key=key)
            if response["ContentLength"] > max_bytes:
                raise ObjectTooLargeError("stored object exceeds the size limit")
            return response["Body"].read(max_bytes + 1)

        return await asyncio.to_thread(read)

    async def exists(self, key: str) -> bool:
        validate_object_key(key)

        def head() -> bool:
            try:
                self._s3().head_object(Bucket=self.bucket, Key=key)
            except self._s3().exceptions.ClientError:
                return False
            return True

        return await asyncio.to_thread(head)

    async def delete(self, key: str) -> None:
        validate_object_key(key)
        await asyncio.to_thread(self._s3().delete_object, Bucket=self.bucket, Key=key)

    async def delete_prefix(self, prefix: str) -> None:
        if not PREFIX.fullmatch(prefix):
            raise InvalidObjectKeyError("invalid prefix")

        def purge() -> None:
            paginator = self._s3().get_paginator("list_objects_v2")
            for page in paginator.paginate(Bucket=self.bucket, Prefix=prefix):
                objects = [{"Key": item["Key"]} for item in page.get("Contents", [])]
                if objects:
                    self._s3().delete_objects(Bucket=self.bucket, Delete={"Objects": objects})

        await asyncio.to_thread(purge)

    async def presign_get(self, key: str, ttl_seconds: int) -> PresignedRequest:
        validate_object_key(key)
        url = await asyncio.to_thread(
            self._s3().generate_presigned_url,
            "get_object",
            Params={"Bucket": self.bucket, "Key": key},
            ExpiresIn=ttl_seconds,
        )
        return PresignedRequest(url, "GET", {}, ttl_seconds)

    async def presign_put(
        self,
        key: str,
        ttl_seconds: int,
        content_type: str,
        size_bytes: int,
        sha256_hex: str | None = None,
    ) -> PresignedRequest:
        validate_object_key(key)
        params: dict[str, Any] = {
            "Bucket": self.bucket,
            "Key": key,
            "ContentType": content_type,
            "ContentLength": size_bytes,
        }
        headers = {"Content-Type": content_type, "Content-Length": str(size_bytes)}
        if sha256_hex:
            # The store rejects a body whose SHA-256 differs from the one we registered.
            checksum = base64.b64encode(bytes.fromhex(sha256_hex)).decode()
            params["ChecksumSHA256"] = checksum
            headers["x-amz-checksum-sha256"] = checksum
        url = await asyncio.to_thread(
            self._s3().generate_presigned_url, "put_object", Params=params, ExpiresIn=ttl_seconds
        )
        return PresignedRequest(url, "PUT", headers, ttl_seconds)


def build_storage(settings: Settings) -> StoragePort:
    if settings.storage_backend == "s3":
        return S3Storage(settings)
    if settings.environment == "production":
        # Local disk is allowed in production only for single-host self-hosted profiles.
        if settings.deployment_model.value == "cloud_saas":
            raise StorageError("cloud SaaS requires S3-compatible object storage")
    return LocalFilesystemStorage(settings.storage_local_root)
