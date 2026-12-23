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
from app.publishing.untrusted import (
    MAX_HANDLE,
    MAX_NAME,
    safe_https_url,
    sanitize_inline,
    sanitize_remote_text,
)

MASTODON_SCOPES = "read:accounts read:statuses read:notifications write:statuses write:media"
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


# ------------------------------------------------------------------ engagement (read side)

PAGE_SIZE = 40
MASTODON_NOTIFICATION_TYPES = {
    "mention": "mention",
    "favourite": "like",
    "reblog": "repost",
    "follow": "follow",
}
BLUESKY_REASONS = {
    "mention": "mention",
    "reply": "reply",
    "quote": "quote",
    "like": "like",
    "repost": "repost",
    "follow": "follow",
}


@dataclass(frozen=True)
class RemoteEngagement:
    """One notification, already sanitised. ``text`` is untrusted data (display only)."""

    external_id: str
    kind: str
    author_handle: str
    author_display_name: str
    author_url: str | None
    text: str
    url: str | None
    created_at: datetime
    target_id: str | None  # remote id/uri of our post this refers to (for publication linking)
    ref: dict[str, str]  # provider reference used to reply (never user-controlled text)


def _remote_time(value: object) -> datetime:
    if isinstance(value, str):
        try:
            when = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return when if when.tzinfo else when.replace(tzinfo=UTC)
        except ValueError:
            pass
    raise ValueError("bad_timestamp")


def _short(value: object, limit: int = 300) -> str | None:
    return value if isinstance(value, str) and 0 < len(value) <= limit else None


def parse_mastodon_notification(item: object, origin_host: str) -> RemoteEngagement | None:
    """Map one ``/api/v1/notifications`` entry; None for unsupported or malformed entries."""
    if not isinstance(item, dict):
        return None
    kind = MASTODON_NOTIFICATION_TYPES.get(str(item.get("type")))
    ident = _short(str(item.get("id", "")), 100)
    account = item.get("account")
    if kind is None or ident is None or not isinstance(account, dict):
        return None
    try:
        created = _remote_time(item.get("created_at"))
    except ValueError:
        return None
    acct = sanitize_inline(account.get("acct"), MAX_HANDLE)
    if not acct:
        return None
    handle = f"@{acct}" if "@" in acct else f"@{acct}@{origin_host}"
    status = item.get("status") if isinstance(item.get("status"), dict) else {}
    status_id = _short(str(status.get("id", "")), 100)
    ref: dict[str, str] = {}
    text = ""
    target: str | None = None
    if kind == "mention":
        text = sanitize_remote_text(status.get("content"))
        if status_id:
            ref = {"id": status_id}
        target = _short(str(status.get("in_reply_to_id") or ""), 100)
    elif status_id:
        target = status_id
    return RemoteEngagement(
        external_id=ident,
        kind=kind,
        author_handle=handle,
        author_display_name=sanitize_inline(account.get("display_name"), MAX_NAME) or acct,
        author_url=safe_https_url(account.get("url")),
        text=text,
        url=safe_https_url(status.get("url")) if kind == "mention" else None,
        created_at=created,
        target_id=target,
        ref=ref,
    )


def _bsky_post_url(uri: str, handle: str) -> str | None:
    if not uri.startswith("at://") or "/app.bsky.feed.post/" not in uri:
        return None
    return safe_https_url(f"https://bsky.app/profile/{handle}/post/{uri.rsplit('/', 1)[-1]}")


def parse_bluesky_notification(item: object) -> RemoteEngagement | None:
    if not isinstance(item, dict):
        return None
    kind = BLUESKY_REASONS.get(str(item.get("reason")))
    uri, cid = _short(item.get("uri"), 500), _short(item.get("cid"), 200)
    author = item.get("author")
    if kind is None or uri is None or not isinstance(author, dict):
        return None
    try:
        created = _remote_time(item.get("indexedAt") or (item.get("record") or {}).get("createdAt"))
    except (ValueError, AttributeError):
        return None
    handle = sanitize_inline(author.get("handle"), MAX_HANDLE)
    if not handle:
        return None
    record = item.get("record") if isinstance(item.get("record"), dict) else {}
    ref: dict[str, str] = {}
    text = ""
    url = None
    target = _short(item.get("reasonSubject"), 500)
    if kind in ("mention", "reply", "quote"):
        text = sanitize_remote_text(record.get("text"))
        url = _bsky_post_url(uri, handle)
        if cid and uri.startswith("at://"):
            ref = {"uri": uri, "cid": cid}
            reply = record.get("reply") if isinstance(record.get("reply"), dict) else {}
            root = reply.get("root") if isinstance(reply.get("root"), dict) else {}
            root_uri, root_cid = _short(root.get("uri"), 500), _short(root.get("cid"), 200)
            ref["root_uri"], ref["root_cid"] = (
                (root_uri, root_cid)
                if root_uri and root_cid
                else (
                    uri,
                    cid,
                )
            )
    return RemoteEngagement(
        external_id=uri,
        kind=kind,
        author_handle=handle if handle.startswith("@") else f"@{handle}",
        author_display_name=sanitize_inline(author.get("displayName"), MAX_NAME) or handle,
        author_url=safe_https_url(f"https://bsky.app/profile/{handle}"),
        text=text,
        url=url,
        created_at=created,
        target_id=target,
        ref=ref,
    )


def _numeric(value: str) -> int:
    return int(value) if value.isdigit() else -1


async def fetch_mastodon_engagement(
    channel: MastodonChannel, cursor: str | None, origin_host: str, max_pages: int
) -> tuple[list[RemoteEngagement], str | None]:
    """Newest-first notifications since ``cursor`` (a notification id); returns the new cursor."""
    found: list[RemoteEngagement] = []
    seen_cursor = cursor
    page_cursor = cursor
    for _ in range(max(1, max_pages)):
        params: list[tuple[str, str]] = [("limit", str(PAGE_SIZE))]
        params += [("types[]", name) for name in MASTODON_NOTIFICATION_TYPES]
        if page_cursor:
            params.append(("min_id", page_cursor))
        response = await _send(
            channel.client.http,
            "GET",
            f"{channel.client.origin}/api/v1/notifications",
            params=params,
            headers={"Authorization": f"Bearer {channel.token}"},
        )
        if response.status_code == 403:
            raise ProviderError("permanent", "missing_scope")
        classify(response)
        try:
            body = response.json()
        except ValueError as exc:
            raise ProviderError("transient", "provider_bad_response") from exc
        if not isinstance(body, list):
            raise ProviderError("transient", "provider_bad_response")
        ids = [str(i.get("id", "")) for i in body if isinstance(i, dict)]
        numeric = [_numeric(i) for i in ids if _numeric(i) >= 0]
        for entry in body:
            parsed = parse_mastodon_notification(entry, origin_host)
            if parsed is not None:
                found.append(parsed)
        if not numeric:
            break
        highest = str(max(numeric))
        if seen_cursor is None or _numeric(highest) > _numeric(seen_cursor):
            seen_cursor = highest
        if len(body) < PAGE_SIZE or not page_cursor:
            break  # first sync only takes the newest page; later syncs stop when caught up
        page_cursor = highest
    return found, seen_cursor


async def fetch_bluesky_engagement(
    channel: BlueskyChannel, cursor: str | None, max_pages: int
) -> tuple[list[RemoteEngagement], str | None]:
    """Newest-first notifications; stops at the ``cursor`` (newest ``indexedAt`` already seen)."""
    found: list[RemoteEngagement] = []
    newest = cursor
    page: str | None = None
    for _ in range(max(1, max_pages)):
        params = {"limit": str(PAGE_SIZE)}
        if page:
            params["cursor"] = page
        response = await _send(
            channel.client.http,
            "GET",
            f"{channel.client.service}/xrpc/app.bsky.notification.listNotifications",
            params=params,
            headers={"Authorization": f"Bearer {channel.access_jwt}"},
        )
        classify(response, auth_errors=frozenset({"ExpiredToken", "InvalidToken"}))
        body = _json(response)
        items = body.get("notifications")
        if not isinstance(items, list):
            raise ProviderError("transient", "provider_bad_response")
        caught_up = False
        for entry in items:
            parsed = parse_bluesky_notification(entry)
            if parsed is None:
                continue
            stamp = parsed.created_at.isoformat()
            if cursor and stamp <= cursor:
                caught_up = True
                continue
            found.append(parsed)
            if newest is None or stamp > newest:
                newest = stamp
        page = body.get("cursor") if isinstance(body.get("cursor"), str) else None
        if caught_up or not page or not cursor or len(items) < PAGE_SIZE:
            break  # first sync only takes the newest page
    return found, newest
