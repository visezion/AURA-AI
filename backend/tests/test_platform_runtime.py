# ruff: noqa: S105, S106
import asyncio
import json
import logging
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from redis.exceptions import ConnectionError as RedisConnectionError

from app.api.routes.metrics import metrics_access_allowed
from app.core.cache import (
    ScopedCache,
    UnscopedCacheKeyError,
    platform_key,
    tenant_key,
    tenant_only_key,
)
from app.core.config import Settings
from app.core.jobs import (
    HANDLERS,
    InvalidJobError,
    _validate_payload,
    backoff_seconds,
    register_handler,
)
from app.core.logging import JsonFormatter, RedactionFilter, redact
from app.core.malware import (
    ClamAvScanner,
    DisabledScanner,
    ScannerConfigurationError,
    build_scanner,
    parse_clamd_reply,
)
from app.core.middleware import (
    RateLimitMiddleware,
    RequestContextMiddleware,
    SecurityHeadersMiddleware,
)
from app.core.storage import (
    InvalidObjectKeyError,
    LocalFilesystemStorage,
    PresignUnsupportedError,
    S3Storage,
    new_object_key,
    validate_object_key,
)
from app.models import ScanStatus

TENANT, WORKSPACE = uuid4(), uuid4()


# --- cache key guard ---------------------------------------------------------------------


def test_tenant_key_has_documented_shape() -> None:
    assert tenant_key(TENANT, WORKSPACE, "ns", "k") == f"aura:t:{TENANT}:w:{WORKSPACE}:ns:k"
    assert tenant_only_key(TENANT, "ns", "k") == f"aura:t:{TENANT}:w:_:ns:k"
    assert platform_key("rl", "abc") == "aura:p:rl:abc"


@pytest.mark.parametrize(
    "args",
    [
        (None, WORKSPACE, "ns", "k"),
        (TENANT, None, "ns", "k"),
        ("not-a-uuid", WORKSPACE, "ns", "k"),
        (TENANT, WORKSPACE, "n:s", "k"),
        (TENANT, WORKSPACE, "ns", "k*"),
        (TENANT, WORKSPACE, "ns", ""),
    ],
)
def test_unscoped_or_unsafe_keys_are_refused(args) -> None:
    with pytest.raises(UnscopedCacheKeyError):
        tenant_key(*args)


class FakeRedis:
    def __init__(self) -> None:
        self.data: dict[str, tuple[str, int | None]] = {}

    async def get(self, key):
        return self.data.get(key, (None, None))[0]

    async def set(self, key, value, ex=None):
        self.data[key] = (value, ex)

    async def delete(self, key):
        self.data.pop(key, None)


@pytest.mark.asyncio
async def test_scoped_cache_isolates_tenants_and_requires_ttl() -> None:
    fake = FakeRedis()
    cache = ScopedCache(fake)  # type: ignore[arg-type]
    other = uuid4()
    await cache.set(TENANT, WORKSPACE, "ns", "k", "a", ttl_seconds=30)
    assert await cache.get(TENANT, WORKSPACE, "ns", "k") == "a"
    assert await cache.get(other, WORKSPACE, "ns", "k") is None
    assert await cache.get(TENANT, None, "ns", "k") is None
    with pytest.raises(ValueError):
        await cache.set(TENANT, WORKSPACE, "ns", "k", "a", ttl_seconds=0)
    with pytest.raises(UnscopedCacheKeyError):
        await cache.get(None, WORKSPACE, "ns", "k")  # type: ignore[arg-type]
    await cache.delete(TENANT, WORKSPACE, "ns", "k")
    assert await cache.get(TENANT, WORKSPACE, "ns", "k") is None


# --- logging -----------------------------------------------------------------------------


def test_redaction_masks_tokens_and_sensitive_keys() -> None:
    assert redact({"authorization": "Bearer abc", "ok": "x", "n": {"api_key": "k"}}) == {
        "authorization": "[REDACTED]",
        "ok": "x",
        "n": {"api_key": "[REDACTED]"},
    }
    record = logging.LogRecord(
        "t", logging.INFO, "f", 1, "login with Bearer abc.def and password=hunter2", None, None
    )
    record.csrf_token = "secret-value"
    RedactionFilter().filter(record)
    line = json.loads(JsonFormatter().format(record))
    assert "hunter2" not in json.dumps(line) and "abc.def" not in json.dumps(line)
    assert line["csrf_token"] == "[REDACTED]"


# --- middleware --------------------------------------------------------------------------


class ScriptedRedis:
    def __init__(self, results=None, error=None) -> None:
        self.results, self.error = list(results or []), error

    async def eval(self, *args):
        if self.error:
            raise self.error
        return self.results.pop(0)


def _app(settings: Settings, redis: ScriptedRedis) -> TestClient:
    app = FastAPI()

    @app.get("/ping")
    async def ping() -> dict[str, bool]:
        return {"ok": True}

    @app.post("/write")
    async def write() -> dict[str, bool]:
        return {"ok": True}

    app.add_middleware(RateLimitMiddleware, settings=settings, client_factory=lambda: redis)
    app.add_middleware(SecurityHeadersMiddleware, production=settings.environment == "production")
    app.add_middleware(RequestContextMiddleware)
    return TestClient(app)


def test_request_id_is_honored_generated_and_headers_are_set() -> None:
    client = _app(Settings(environment="production"), ScriptedRedis([[1, 0]] * 3))
    response = client.get("/ping", headers={"X-Request-ID": "abcdef123456"})
    assert response.headers["x-request-id"] == "abcdef123456"
    assert client.get("/ping", headers={"X-Request-ID": "bad id!"}).headers["x-request-id"] != (
        "bad id!"
    )
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["x-frame-options"] == "DENY"
    assert "frame-ancestors 'none'" in response.headers["content-security-policy"]
    assert "max-age" in response.headers["strict-transport-security"]


def test_hsts_is_not_sent_in_development() -> None:
    client = _app(Settings(environment="development"), ScriptedRedis([[1, 0]]))
    assert "strict-transport-security" not in client.get("/ping").headers


def test_rate_limit_returns_429_with_retry_after() -> None:
    client = _app(Settings(rate_limit_enabled=True), ScriptedRedis([[1, 0], [0, 7]]))
    assert client.get("/ping").status_code == 200
    limited = client.get("/ping")
    assert limited.status_code == 429
    assert limited.headers["retry-after"] == "7"


def test_valkey_outage_fails_open_in_dev_and_closed_for_production_writes() -> None:
    down = RedisConnectionError("down")
    dev = _app(
        Settings(environment="development", rate_limit_enabled=True), ScriptedRedis(error=down)
    )
    assert dev.post("/write").status_code == 200
    prod = _app(
        Settings(environment="production", rate_limit_enabled=True), ScriptedRedis(error=down)
    )
    assert prod.get("/ping").status_code == 200
    blocked = prod.post("/write")
    assert blocked.status_code == 503 and "retry-after" in blocked.headers


def test_metrics_access_requires_allowed_network_or_token() -> None:
    settings = Settings(metrics_enabled=True, metrics_bearer_token="s3cret")  # type: ignore[arg-type]
    assert metrics_access_allowed(settings, "127.0.0.1", None)
    assert not metrics_access_allowed(settings, "203.0.113.9", None)
    assert not metrics_access_allowed(settings, "203.0.113.9", "Bearer wrong")
    assert metrics_access_allowed(settings, "203.0.113.9", "Bearer s3cret")
    assert not metrics_access_allowed(settings, None, None)


# --- jobs --------------------------------------------------------------------------------


def test_job_payload_rejects_secrets_and_oversize() -> None:
    assert _validate_payload({"product_id": str(uuid4())})
    with pytest.raises(InvalidJobError):
        _validate_payload({"nested": [{"access_token": "x"}]})
    with pytest.raises(InvalidJobError):
        _validate_payload({"blob": "x" * 9000})


def test_handler_registry_validates_names_and_rejects_duplicates() -> None:
    with pytest.raises(InvalidJobError):
        register_handler("NoDomain")
    assert "system.noop" in _registered()
    with pytest.raises(InvalidJobError):
        register_handler("system.noop")(lambda ctx: None)  # type: ignore[arg-type, return-value]


def _registered() -> dict:
    import app.worker.handlers  # noqa: F401

    return HANDLERS


def test_backoff_is_bounded_exponential() -> None:
    settings = Settings(jobs_retry_base_seconds=10, jobs_retry_max_seconds=100)
    assert 8 <= backoff_seconds(settings, 1) <= 12
    assert 16 <= backoff_seconds(settings, 2) <= 24
    assert backoff_seconds(settings, 20) <= 120


# --- storage -----------------------------------------------------------------------------


def test_object_keys_are_server_shaped_and_scope_checked() -> None:
    key = new_object_key(TENANT, WORKSPACE)
    assert validate_object_key(key, TENANT, WORKSPACE) == key
    with pytest.raises(InvalidObjectKeyError):
        validate_object_key(key, uuid4(), WORKSPACE)
    for bad in ("../etc/passwd", f"t/{TENANT}/w/{WORKSPACE}/o/../../x", key + "/x", ""):
        with pytest.raises(InvalidObjectKeyError):
            validate_object_key(bad)


@pytest.mark.asyncio
async def test_local_storage_roundtrip_limits_and_traversal(tmp_path: Path) -> None:
    storage = LocalFilesystemStorage(tmp_path)
    key = new_object_key(TENANT, WORKSPACE)
    await storage.put(key, b"hello", "text/plain")
    assert await storage.exists(key)
    assert await storage.get(key, max_bytes=10) == b"hello"
    with pytest.raises(Exception, match="size limit"):
        await storage.get(key, max_bytes=2)
    with pytest.raises(PresignUnsupportedError):
        await storage.presign_get(key, 60)
    with pytest.raises(InvalidObjectKeyError):
        await storage.put("../../escape", b"x", "text/plain")
    await storage.delete_prefix(f"t/{TENANT}/")
    assert not await storage.exists(key)


class FakeS3Client:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []

    def generate_presigned_url(self, operation, Params, ExpiresIn):  # noqa: N803
        self.calls.append((operation, Params))
        return f"https://s3.example.test/{Params['Key']}?X-Amz-Expires={ExpiresIn}"


@pytest.mark.asyncio
async def test_s3_presigns_short_lived_scoped_urls() -> None:
    settings = Settings(
        storage_backend="s3",
        s3_bucket="aura",
        s3_access_key_id="id",  # type: ignore[arg-type]
        s3_secret_access_key="secret",  # type: ignore[arg-type]
    )
    client = FakeS3Client()
    storage = S3Storage(settings, client=client)
    key = new_object_key(TENANT, WORKSPACE)
    put = await storage.presign_put(key, 120, "image/png", 99)
    assert put.method == "PUT" and put.expires_in == 120 and "ContentLength" in client.calls[0][1]
    assert (await storage.presign_get(key, 60)).method == "GET"
    with pytest.raises(InvalidObjectKeyError):
        await storage.presign_get("t/other/key", 60)


def test_s3_backend_requires_credentials() -> None:
    with pytest.raises(ValueError):
        Settings(storage_backend="s3", s3_bucket="aura")


# --- malware scanning --------------------------------------------------------------------


def test_clamd_reply_parsing() -> None:
    assert parse_clamd_reply("stream: OK").status is ScanStatus.CLEAN
    verdict = parse_clamd_reply("stream: Eicar-Test-Signature FOUND")
    assert verdict.status is ScanStatus.INFECTED and verdict.signature == "Eicar-Test-Signature"
    assert parse_clamd_reply("INSTREAM size limit exceeded. ERROR").status is ScanStatus.ERROR


def test_disabled_scanner_is_refused_in_production() -> None:
    assert isinstance(build_scanner(Settings(environment="development")), DisabledScanner)
    with pytest.raises(ScannerConfigurationError):
        build_scanner(Settings(environment="production"))
    assert isinstance(
        build_scanner(Settings(environment="production", malware_scanner="clamav")), ClamAvScanner
    )


@pytest.mark.asyncio
async def test_clamav_instream_protocol_and_fail_closed() -> None:
    received = bytearray()

    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        assert await reader.readexactly(10) == b"zINSTREAM\0"
        while True:
            size = int.from_bytes(await reader.readexactly(4), "big")
            if size == 0:
                break
            received.extend(await reader.readexactly(size))
        reply = b"stream: Win.Test.EICAR FOUND\0" if b"EICAR" in received else b"stream: OK\0"
        writer.write(reply)
        await writer.drain()
        writer.close()

    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    async with server:
        scanner = ClamAvScanner("127.0.0.1", port, 5)
        assert (await scanner.scan(b"harmless")).status is ScanStatus.CLEAN
        assert (await scanner.scan(b"xx EICAR xx")).status is ScanStatus.INFECTED
    unreachable = ClamAvScanner("127.0.0.1", port, 1)
    assert (await unreachable.scan(b"x")).status is ScanStatus.ERROR


# --- migration contract ------------------------------------------------------------------


def test_platform_migration_enables_forced_rls_and_chains_correctly() -> None:
    source = (
        Path(__file__).parents[1] / "alembic" / "versions" / "20261224_0010_platform_runtime.py"
    ).read_text(encoding="utf-8")
    assert 'revision: str = "20261224_0010"' in source
    assert 'down_revision: str | None = "20261224_0009"' in source
    for table in ("jobs", "stored_objects", "emergency_stops", "feature_flags"):
        assert f'"{table}"' in source
    assert source.count("FORCE ROW LEVEL SECURITY") == 1  # helper applied to every table
    assert '_tenant_policy("jobs")' in source and '_tenant_policy("stored_objects")' in source
    assert "SET search_path = public, pg_temp" in source


def test_access_log_and_metrics_use_the_route_template_not_unmatched(caplog) -> None:
    """Outer middleware must see the matched route template (low-cardinality label)."""
    import logging

    from fastapi.testclient import TestClient

    from app.main import app

    http_logger = logging.getLogger("aura.http")
    http_logger.addHandler(caplog.handler)  # the access logger may not propagate to root
    with caplog.at_level(logging.INFO, logger="aura.http"):
        client = TestClient(app)
        client.get("/api/v1/health/live")
        client.get("/api/v1/tenants/00000000-0000-0000-0000-000000000000/ai-policy")
        client.get("/definitely/not/a/route")
    http_logger.removeHandler(caplog.handler)
    routes = [r.route for r in caplog.records if getattr(r, "route", None)]
    assert "/api/v1/health/live" in routes
    assert "/api/v1/tenants/{tenant_id}/ai-policy" in routes  # the template, not the raw path
    assert routes[-1] == "unmatched"
