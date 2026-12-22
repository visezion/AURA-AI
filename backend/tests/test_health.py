from fastapi.testclient import TestClient

from app.api.routes import health
from app.main import app


def test_liveness() -> None:
    with TestClient(app) as client:
        response = client.get("/api/v1/health/live")

    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "service": "aura-api",
        "components": None,
    }


def test_readiness_when_dependencies_are_up(monkeypatch) -> None:
    async def ready() -> bool:
        return True

    monkeypatch.setattr(health, "database_is_ready", ready)
    monkeypatch.setattr(health, "cache_is_ready", ready)

    with TestClient(app) as client:
        response = client.get("/api/v1/health/ready")

    assert response.status_code == 200
    assert response.json()["status"] == "ok"


def test_readiness_fails_closed(monkeypatch) -> None:
    async def database_down() -> bool:
        return False

    async def cache_up() -> bool:
        return True

    monkeypatch.setattr(health, "database_is_ready", database_down)
    monkeypatch.setattr(health, "cache_is_ready", cache_up)

    with TestClient(app) as client:
        response = client.get("/api/v1/health/ready")

    assert response.status_code == 503
    assert response.json()["status"] == "degraded"
    assert response.json()["components"]["database"]["status"] == "down"
