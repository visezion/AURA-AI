import ipaddress
import secrets

from fastapi import APIRouter, HTTPException, Request, Response
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest

from app.core.config import Settings, get_settings
from app.core.metrics import REGISTRY

router = APIRouter(include_in_schema=False)


def metrics_access_allowed(settings: Settings, client_host: str | None, authorization: str | None):
    """Allow when the peer is in an allowed network or presents the configured bearer token."""
    token = settings.metrics_bearer_token
    if token is not None and authorization:
        scheme, _, supplied = authorization.partition(" ")
        if scheme.lower() == "bearer" and secrets.compare_digest(
            supplied.encode(), token.get_secret_value().encode()
        ):
            return True
    try:
        peer = ipaddress.ip_address(client_host or "")
    except ValueError:
        return False
    return any(
        peer in ipaddress.ip_network(network, strict=False)
        for network in settings.metrics_allowed_networks
    )


@router.get("/metrics")
async def metrics(request: Request) -> Response:
    settings = get_settings()
    if not settings.metrics_enabled:
        raise HTTPException(status_code=404)
    client_host = request.client.host if request.client else None
    if not metrics_access_allowed(settings, client_host, request.headers.get("authorization")):
        raise HTTPException(status_code=404)
    return Response(generate_latest(REGISTRY), media_type=CONTENT_TYPE_LATEST)
