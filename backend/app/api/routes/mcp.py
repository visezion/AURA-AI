"""AURA MCP endpoint (Streamable HTTP, stateless JSON responses) at ``/mcp``.

Authenticated only with a personal access token (``Authorization: Bearer aura_pat_...``).
"""

import json
import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.access_tokens import TOKEN_PREFIX, authenticate_access_token, record_mcp_client
from app.core.config import Settings, get_settings
from app.core.database import get_database_session
from app.core.middleware import client_ip
from app.mcp import protocol
from app.mcp.tools import ToolContext

router = APIRouter(tags=["mcp"], include_in_schema=False)
MAX_BATCH = 20


def _unauthorized() -> HTTPException:
    return HTTPException(
        401,
        detail={"code": "invalid_access_token"},
        headers={"WWW-Authenticate": 'Bearer realm="aura-mcp"'},
    )


@router.post("/mcp")
async def mcp_post(
    request: Request,
    session: Annotated[AsyncSession, Depends(get_database_session)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> Response:
    # DNS-rebinding defence required by the MCP transport spec: browsers always send Origin.
    origin = request.headers.get("origin")
    if origin is not None and origin not in settings.cors_origins:
        raise HTTPException(403, detail={"code": "origin_denied"})
    authorization = request.headers.get("authorization", "")
    scheme, _, credential = authorization.partition(" ")
    if scheme.lower() != "bearer" or not credential.startswith(TOKEN_PREFIX):
        raise _unauthorized()
    identity = await authenticate_access_token(
        credential.strip(), request, session, settings, enforce_route=False, rate_limit=False
    )
    version = request.headers.get("mcp-protocol-version")
    if version is not None and version not in protocol.SUPPORTED_VERSIONS:
        raise HTTPException(400, detail={"code": "unsupported_protocol_version"})

    try:
        message = json.loads(await request.body())
    except (ValueError, UnicodeDecodeError):
        return JSONResponse(protocol.error_response(None, protocol.PARSE_ERROR, "Parse error"))

    assert identity.token_id and identity.token_tenant_id and identity.token_workspace_id  # noqa: S101
    ip = client_ip(request.scope, trust_forwarded_for=settings.rate_limit_trust_forwarded_for)
    session_id = request.headers.get("mcp-session-id")

    def context_for(rpc_id: Any) -> ToolContext:
        return ToolContext(
            app=request.app,
            authorization=f"Bearer {credential.strip()}",
            tenant_id=identity.token_tenant_id,
            workspace_id=identity.token_workspace_id,
            token_id=identity.token_id,
            rpc_id=rpc_id,
            session_id=session_id,
            client_ip=ip,
        )

    scopes = identity.token_scopes
    if isinstance(message, list):  # JSON-RPC batch (older protocol revisions)
        if not message or len(message) > MAX_BATCH:
            return JSONResponse(
                protocol.error_response(None, protocol.INVALID_REQUEST, "Invalid batch")
            )
        responses = []
        for item in message:
            response, _ = await protocol.handle_message(item, context_for, scopes)
            if response is not None:
                responses.append(response)
        if not responses:
            return Response(status_code=202)
        return JSONResponse(responses)

    response, initialized = await protocol.handle_message(message, context_for, scopes)
    if initialized:
        params = message.get("params") if isinstance(message.get("params"), dict) else {}
        await record_mcp_client(
            session,
            identity.token_tenant_id,
            identity.token_workspace_id,
            identity.token_id,
            params.get("clientInfo"),
        )
    if response is None:
        return Response(status_code=202)
    headers = {}
    if initialized:
        # Random, non-authoritative session id: lets clients correlate calls; no server state.
        headers["Mcp-Session-Id"] = uuid.uuid4().hex
    return JSONResponse(response, headers=headers)


@router.api_route("/mcp", methods=["GET", "DELETE"])
async def mcp_unsupported() -> Response:
    # No server-initiated SSE stream and no server-side sessions to terminate.
    return Response(status_code=405, headers={"Allow": "POST"})
