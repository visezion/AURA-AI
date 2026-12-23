"""Official-API clients for Mastodon and Bluesky (plain httpx; no SDKs).

Errors are classified so callers can apply bounded retries: ``transient`` (5xx/network),
``rate_limited`` (429 with Retry-After), ``auth`` (401/expired token -> needs_reauth) and
``permanent``. Tokens and passwords never appear in exceptions, logs or return values other
than the dedicated token fields.
"""

import base64
import hashlib
import secrets
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from urllib.parse import quote, urlencode

import httpx

from app.publishing.text import (
    BLUESKY_MAX_BYTES,
    BLUESKY_MAX_GRAPHEMES,
    grapheme_length,
    link_facets,
)

MASTODON_SCOPES = "read:accounts read:statuses write:statuses write:media"
USER_AGENT = "AURA-AI/1.0 (+self-hosted marketing OS)"
MAX_RETRY_AFTER = 3600
DEFAULT_RETRY_AFTER = 60


class ProviderError(Exception):
    def __init__(self, kind: str, code: str, retry_after: int | None = None) -> None:
        self.kind = kind  # transient | rate_limited | auth | permanent
        self.code = code
        self.retry_after = retry_after
        super().__init__(f"{kind}:{code}")


def pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    )
    return verifier, challenge


def _retry_after(response: httpx.Response) -> int:
    raw = response.headers.get("retry-after")
    if raw:
        try:
            return max(1, min(int(float(raw)), MAX_RETRY_AFTER))
        except ValueError:
            try:
                when = datetime.strptime(raw, "%a, %d %b %Y %H:%M:%S GMT").replace(tzinfo=UTC)
                return max(1, min(int((when - datetime.now(UTC)).total_seconds()), MAX_RETRY_AFTER))
            except ValueError:
                pass
    reset = response.headers.get("x-ratelimit-reset") or response.headers.get("ratelimit-reset")
    if reset:
        try:
            when = datetime.fromisoformat(reset.replace("Z", "+00:00"))
            if when.tzinfo is None:
                when = when.replace(tzinfo=UTC)
            return max(1, min(int((when - datetime.now(UTC)).total_seconds()), MAX_RETRY_AFTER))
        except ValueError:
            try:
                return max(1, min(int(float(reset)), MAX_RETRY_AFTER))
            except ValueError:
                pass
    return DEFAULT_RETRY_AFTER


def classify(response: httpx.Response, *, auth_errors: frozenset[str] = frozenset()) -> None:
    """Raise a ProviderError unless the response is 2xx."""
    status = response.status_code
    if 200 <= status < 300:
        return
    error_name = ""
    try:
        body = response.json()
        error_name = str(body.get("error", "")) if isinstance(body, dict) else ""
    except ValueError:
        pass
    if status == 401 or error_name in auth_errors:
        raise ProviderError("auth", "needs_reauth")
    if status == 429:
        raise ProviderError("rate_limited", "rate_limited", _retry_after(response))
    if status in (408, 425) or status >= 500:
        raise ProviderError("transient", f"provider_http_{status}")
    raise ProviderError("permanent", f"provider_http_{status}")


async def _send(client: httpx.AsyncClient, method: str, url: str, **kwargs: Any) -> httpx.Response:
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json", **kwargs.pop("headers", {})}
    try:
        return await client.request(
            method, url, headers=headers, follow_redirects=False, timeout=20.0, **kwargs
        )
    except httpx.TransportError as exc:
        raise ProviderError("transient", "provider_unreachable") from exc


def _json(response: httpx.Response) -> dict[str, Any]:
    try:
        body = response.json()
    except ValueError as exc:
        raise ProviderError("transient", "provider_bad_response") from exc
    if not isinstance(body, dict):
        raise ProviderError("transient", "provider_bad_response")
    return body


@dataclass(frozen=True)
class Receipt:
    id: str
    url: str | None = None
    uri: str | None = None
    cid: str | None = None

    def as_dict(self) -> dict[str, str | None]:
        return {"id": self.id, "url": self.url, "uri": self.uri, "cid": self.cid}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Receipt:
        return cls(data["id"], data.get("url"), data.get("uri"), data.get("cid"))


@dataclass(frozen=True)
class AccountInfo:
    account_id: str
    handle: str
    display_name: str


class MastodonClient:
    def __init__(self, http: httpx.AsyncClient, origin: str) -> None:
        self.http, self.origin = http, origin

    async def register_app(self, redirect_uri: str) -> tuple[str, str]:
        response = await _send(
            self.http,
            "POST",
            f"{self.origin}/api/v1/apps",
            data={
                "client_name": "AURA AI",
                "redirect_uris": redirect_uri,
                "scopes": MASTODON_SCOPES,
            },
        )
        classify(response)
        body = _json(response)
        try:
            return str(body["client_id"]), str(body["client_secret"])
        except KeyError as exc:
            raise ProviderError("permanent", "app_registration_failed") from exc

    def authorize_url(self, client_id: str, redirect_uri: str, state: str, challenge: str) -> str:
        query = urlencode(
            {
                "response_type": "code",
                "client_id": client_id,
                "redirect_uri": redirect_uri,
                "scope": MASTODON_SCOPES,
                "state": state,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
            }
        )
        return f"{self.origin}/oauth/authorize?{query}"

    async def exchange_code(
        self, client_id: str, client_secret: str, redirect_uri: str, code: str, verifier: str
    ) -> str:
        response = await _send(
            self.http,
            "POST",
            f"{self.origin}/oauth/token",
            data={
                "grant_type": "authorization_code",
                "client_id": client_id,
                "client_secret": client_secret,
                "redirect_uri": redirect_uri,
                "code": code,
                "code_verifier": verifier,
                "scope": MASTODON_SCOPES,
            },
        )
        if response.status_code in (400, 401):
            raise ProviderError("permanent", "oauth_code_rejected")
        classify(response)
        token = _json(response).get("access_token")
        if not isinstance(token, str) or not token:
            raise ProviderError("permanent", "oauth_no_token")
        return token

    async def verify_credentials(self, token: str) -> AccountInfo:
        response = await _send(
            self.http,
            "GET",
            f"{self.origin}/api/v1/accounts/verify_credentials",
            headers={"Authorization": f"Bearer {token}"},
        )
        classify(response)
        body = _json(response)
        try:
            account_id = str(body["id"])
            handle = str(body["acct"])
        except KeyError as exc:
            raise ProviderError("permanent", "account_verification_failed") from exc
        return AccountInfo(account_id, handle, str(body.get("display_name") or handle))

    async def revoke(self, client_id: str, client_secret: str, token: str) -> None:
        response = await _send(
            self.http,
            "POST",
            f"{self.origin}/oauth/revoke",
            data={"client_id": client_id, "client_secret": client_secret, "token": token},
        )
        classify(response)


class MastodonChannel:
    provider = "mastodon"

    def __init__(self, client: MastodonClient, token: str) -> None:
        self.client, self.token = client, token

    async def post(
        self,
        text: str,
        idempotency_key: str,
        reply_to: Receipt | None,
        root: Receipt | None = None,  # noqa: ARG002 - Mastodon threads only need the parent
    ) -> Receipt:
        payload: dict[str, str] = {"status": text, "visibility": "public"}
        if reply_to is not None:
            payload["in_reply_to_id"] = reply_to.id
        response = await _send(
            self.client.http,
            "POST",
            f"{self.client.origin}/api/v1/statuses",
            json=payload,
            headers={"Authorization": f"Bearer {self.token}", "Idempotency-Key": idempotency_key},
        )
        classify(response)
        body = _json(response)
        if "id" not in body:
            raise ProviderError("transient", "provider_bad_response")
        return Receipt(id=str(body["id"]), url=body.get("url"))

    async def metrics(self, receipt: Receipt) -> tuple[dict[str, int], dict[str, str]]:
        endpoint = f"/api/v1/statuses/{quote(receipt.id, safe='')}"
        response = await _send(
            self.client.http,
            "GET",
            f"{self.client.origin}{endpoint}",
            headers={"Authorization": f"Bearer {self.token}"},
        )
        classify(response)
        body = _json(response)
        try:
            metrics = {
                "likes": int(body["favourites_count"]),
                "reposts": int(body["reblogs_count"]),
                "replies": int(body["replies_count"]),
            }
        except (KeyError, TypeError, ValueError) as exc:
            raise ProviderError("permanent", "metrics_unavailable") from exc
        return metrics, {"provider": "mastodon", "endpoint": f"GET {endpoint}"}


class BlueskyClient:
    def __init__(self, http: httpx.AsyncClient, service_url: str) -> None:
        self.http, self.service = http, service_url.rstrip("/")

    async def create_session(self, identifier: str, password: str) -> dict[str, Any]:
        response = await _send(
            self.http,
            "POST",
            f"{self.service}/xrpc/com.atproto.server.createSession",
            json={"identifier": identifier, "password": password},
        )
        if response.status_code in (400, 401):
            raise ProviderError("permanent", "invalid_credentials")
        classify(response)
        return _session(_json(response))

    async def refresh_session(self, refresh_jwt: str) -> dict[str, Any]:
        response = await _send(
            self.http,
            "POST",
            f"{self.service}/xrpc/com.atproto.server.refreshSession",
            headers={"Authorization": f"Bearer {refresh_jwt}"},
        )
        if response.status_code in (400, 401):
            raise ProviderError("auth", "needs_reauth")
        classify(response, auth_errors=frozenset({"ExpiredToken", "InvalidToken"}))
        return _session(_json(response))

    async def delete_session(self, refresh_jwt: str) -> None:
        response = await _send(
            self.http,
            "POST",
            f"{self.service}/xrpc/com.atproto.server.deleteSession",
            headers={"Authorization": f"Bearer {refresh_jwt}"},
        )
        classify(response)


def _session(body: dict[str, Any]) -> dict[str, Any]:
    if not all(
        isinstance(body.get(key), str) and body[key] for key in ("accessJwt", "refreshJwt", "did")
    ):
        raise ProviderError("transient", "provider_bad_response")
    return body


class BlueskyChannel:
    provider = "bluesky"

    def __init__(self, client: BlueskyClient, access_jwt: str, did: str, handle: str) -> None:
        self.client, self.access_jwt, self.did, self.handle = client, access_jwt, did, handle

    async def post(
        self,
        text: str,
        idempotency_key: str,  # noqa: ARG002 - atproto createRecord has no idempotency header
        reply_to: Receipt | None,
        root: Receipt | None = None,
    ) -> Receipt:
        if grapheme_length(text) > BLUESKY_MAX_GRAPHEMES or len(text.encode()) > BLUESKY_MAX_BYTES:
            raise ProviderError("permanent", "content_too_long")
        record: dict[str, Any] = {
            "$type": "app.bsky.feed.post",
            "text": text,
            "createdAt": datetime.now(UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
        }
        facets = link_facets(text)
        if facets:
            record["facets"] = facets
        if reply_to is not None and reply_to.uri and reply_to.cid:
            top = root or reply_to
            record["reply"] = {
                "root": {"uri": top.uri, "cid": top.cid},
                "parent": {"uri": reply_to.uri, "cid": reply_to.cid},
            }
        response = await _send(
            self.client.http,
            "POST",
            f"{self.client.service}/xrpc/com.atproto.repo.createRecord",
            json={"repo": self.did, "collection": "app.bsky.feed.post", "record": record},
            headers={"Authorization": f"Bearer {self.access_jwt}"},
        )
        classify(response, auth_errors=frozenset({"ExpiredToken", "InvalidToken"}))
        body = _json(response)
        uri, cid = body.get("uri"), body.get("cid")
        if not isinstance(uri, str) or not isinstance(cid, str):
            raise ProviderError("transient", "provider_bad_response")
        rkey = uri.rsplit("/", 1)[-1]
        return Receipt(
            id=uri, uri=uri, cid=cid, url=f"https://bsky.app/profile/{self.handle}/post/{rkey}"
        )

    async def metrics(self, receipt: Receipt) -> tuple[dict[str, int], dict[str, str]]:
        endpoint = "/xrpc/app.bsky.feed.getPosts"
        response = await _send(
            self.client.http,
            "GET",
            f"{self.client.service}{endpoint}",
            params={"uris": receipt.uri or receipt.id},
            headers={"Authorization": f"Bearer {self.access_jwt}"},
        )
        classify(response, auth_errors=frozenset({"ExpiredToken", "InvalidToken"}))
        posts = _json(response).get("posts")
        if not isinstance(posts, list) or not posts or not isinstance(posts[0], dict):
            raise ProviderError("permanent", "metrics_unavailable")
        post = posts[0]
        try:
            metrics = {
                "likes": int(post["likeCount"]),
                "reposts": int(post["repostCount"]),
                "replies": int(post["replyCount"]),
            }
        except (KeyError, TypeError, ValueError) as exc:
            raise ProviderError("permanent", "metrics_unavailable") from exc
        return metrics, {"provider": "bluesky", "endpoint": f"GET {endpoint}"}
