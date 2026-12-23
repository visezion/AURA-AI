"""Regression tests for the pre-production security review (egress guard, body limits)."""

import asyncio

import httpcore
import pytest
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.testclient import TestClient

from app.core.middleware import BodyLimitMiddleware
from app.knowledge.safefetch import (
    GuardedNetworkBackend,
    build_guarded_client,
    is_permitted_address,
    is_public_address,
)


@pytest.mark.parametrize(
    "address",
    ["64:ff9b::a00:1", "64:ff9b::7f00:1", "::ffff:169.254.169.254", "2002:a00:1::", "10.0.0.1"],
)
def test_embedded_private_ipv4_forms_are_not_public(address: str) -> None:
    assert not is_public_address(address)


def test_allow_private_never_permits_metadata_or_link_local() -> None:
    assert is_permitted_address("10.1.2.3", allow_private=True)
    assert is_permitted_address("127.0.0.1", allow_private=True)
    assert not is_permitted_address("10.1.2.3", allow_private=False)
    for blocked in ("169.254.169.254", "fe80::1", "0.0.0.0", "::ffff:169.254.169.254", "224.0.0.1"):  # noqa: S104
        assert not is_permitted_address(blocked, allow_private=True)


def test_connect_time_guard_blocks_rebound_private_answer() -> None:
    async def rebinding(_host: str, _port: int) -> list[str]:
        return ["10.0.0.5"]

    backend = GuardedNetworkBackend(rebinding)
    with pytest.raises(httpcore.ConnectError):
        asyncio.run(backend.connect_tcp("evil.example", 443))


def test_connect_time_guard_blocks_metadata_even_when_private_allowed() -> None:
    async def metadata(_host: str, _port: int) -> list[str]:
        return ["169.254.169.254"]

    backend = GuardedNetworkBackend(metadata, allow_private=True)
    with pytest.raises(httpcore.ConnectError):
        asyncio.run(backend.connect_tcp("nip.example", 80))


def test_egress_clients_use_the_guarded_backend() -> None:
    client = build_guarded_client(5.0, allow_private=False, headers={})
    backend = client._transport._pool._network_backend  # noqa: SLF001
    assert isinstance(backend, GuardedNetworkBackend)


def _app(limit: int) -> Starlette:
    async def echo(request: Request) -> JSONResponse:
        return JSONResponse({"n": len(await request.body())})

    app = Starlette(routes=[Route("/", echo, methods=["POST"])])
    app.add_middleware(BodyLimitMiddleware, max_bytes=limit)
    return app


def test_body_limit_rejects_declared_and_streamed_oversize() -> None:
    client = TestClient(_app(100))
    assert client.post("/", content=b"x" * 100).json() == {"n": 100}
    assert client.post("/", content=b"x" * 101).status_code == 413

    def chunks():
        for _ in range(5):
            yield b"x" * 40

    assert client.post("/", content=chunks()).status_code == 413
