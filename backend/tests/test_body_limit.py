from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app.core.middleware import BodySizeLimitMiddleware


def _client(limit: int = 100) -> TestClient:
    app = FastAPI()
    app.add_middleware(BodySizeLimitMiddleware, max_bytes=limit)

    @app.post("/echo")
    async def echo(request: Request) -> dict[str, int]:
        return {"n": len(await request.body())}

    return TestClient(app)


def test_declared_oversized_body_is_rejected_with_413() -> None:
    assert _client().post("/echo", content=b"x" * 101).status_code == 413
    assert _client().post("/echo", content=b"x" * 100).json() == {"n": 100}


def test_streamed_oversized_body_without_content_length_is_rejected() -> None:
    def chunks():
        yield b"x" * 60
        yield b"x" * 60

    response = _client().post("/echo", content=chunks())
    assert response.status_code == 413
    assert response.json()["detail"]["code"] == "payload_too_large"
