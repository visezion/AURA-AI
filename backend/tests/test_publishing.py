import base64
import json
import os
from datetime import UTC, datetime
from uuid import uuid4

import httpx
import pytest
from pydantic import SecretStr

from app.core.authorization import ROLE_PERMISSIONS, Permission
from app.core.config import Settings
from app.core.secrets import (
    LocalKeyWrapper,
    SecretStore,
    SecretStoreError,
    _Sealed,
    wrapper_from_settings,
)
from app.models import MembershipRole
from app.publishing.executor import _precheck, quiet_hours_end
from app.publishing.netguard import UnsafeUrlError, validate_public_https_url
from app.publishing.providers import (
    BlueskyChannel,
    BlueskyClient,
    MastodonChannel,
    MastodonClient,
    ProviderError,
    Receipt,
    pkce_pair,
)
from app.publishing.text import grapheme_length, link_facets

TENANT, SECRET = uuid4(), uuid4()


def _wrapper(*ids: str) -> LocalKeyWrapper:
    return LocalKeyWrapper({key_id: os.urandom(32) for key_id in ids}, ids[0])


# ---------------------------------------------------------------- secret store


def test_seal_round_trip_and_ciphertext_hides_plaintext() -> None:
    store = SecretStore(_wrapper("k1"))
    sealed = store.seal(TENANT, SECRET, "channel_credentials", b"super-secret-token")
    assert b"super-secret-token" not in sealed.ciphertext + sealed.wrapped_dek
    assert store.open(TENANT, SECRET, "channel_credentials", sealed) == b"super-secret-token"


@pytest.mark.parametrize(
    ("tenant", "secret", "purpose"),
    [(uuid4(), SECRET, "p"), (TENANT, uuid4(), "p"), (TENANT, SECRET, "other")],
)
def test_aad_binds_tenant_secret_and_purpose(tenant, secret, purpose) -> None:
    store = SecretStore(_wrapper("k1"))
    sealed = store.seal(TENANT, SECRET, "p", b"value")
    with pytest.raises(SecretStoreError):
        store.open(tenant, secret, purpose, sealed)


def test_tampered_ciphertext_fails_closed() -> None:
    store = SecretStore(_wrapper("k1"))
    sealed = store.seal(TENANT, SECRET, "p", b"value")
    flipped = bytes([sealed.ciphertext[0] ^ 1]) + sealed.ciphertext[1:]
    with pytest.raises(SecretStoreError):
        store.open(
            TENANT, SECRET, "p", _Sealed(sealed.key_id, sealed.nonce, flipped, sealed.wrapped_dek)
        )


def test_rotation_unwrap_old_key_then_wrap_with_new() -> None:
    old, new = os.urandom(32), os.urandom(32)
    ring = LocalKeyWrapper({"old": old, "new": new}, "old")
    store = SecretStore(ring)
    sealed = store.seal(TENANT, SECRET, "p", b"value")
    aad = f"aura-secret:v1|{TENANT}|{SECRET}|p".encode()
    dek = ring.unwrap("old", sealed.wrapped_dek, aad)
    rewrapped = _Sealed("new", sealed.nonce, sealed.ciphertext, ring.wrap("new", dek, aad))
    assert store.open(TENANT, SECRET, "p", rewrapped) == b"value"
    with pytest.raises(SecretStoreError):
        LocalKeyWrapper({"other": os.urandom(32)}, "other").unwrap("old", sealed.wrapped_dek, aad)


def test_production_without_keys_fails_closed_and_dev_warns() -> None:
    with pytest.raises(SecretStoreError):
        wrapper_from_settings(Settings(_env_file=None, environment="production"))
    assert wrapper_from_settings(Settings(_env_file=None, environment="development"))


def test_master_keys_parsing_and_validation() -> None:
    keys = {
        "a": base64.b64encode(os.urandom(32)).decode(),
        "b": base64.b64encode(os.urandom(32)).decode(),
    }
    settings = Settings(
        _env_file=None,
        environment="production",
        secrets_master_keys=SecretStr(json.dumps(keys)),
        secrets_active_key_id="b",
    )
    assert wrapper_from_settings(settings).active_key_id == "b"
    with pytest.raises(SecretStoreError):
        wrapper_from_settings(
            Settings(
                _env_file=None,
                secrets_master_keys=SecretStr(json.dumps({"a": "AAAA"})),
                secrets_active_key_id="a",
            )
        )
    with pytest.raises(SecretStoreError):
        wrapper_from_settings(
            Settings(_env_file=None, secrets_master_keys=SecretStr(json.dumps(keys)))
        )


def test_channel_manage_is_owner_and_admin_only() -> None:
    allowed = {r for r, perms in ROLE_PERMISSIONS.items() if Permission.CHANNEL_MANAGE in perms}
    assert allowed == {MembershipRole.OWNER, MembershipRole.ADMIN}


# ---------------------------------------------------------------- SSRF guard


async def _resolve_to(*addresses: str):
    async def resolver(_host: str) -> list[str]:
        return list(addresses)

    return resolver


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "url",
    [
        "http://mastodon.social",
        "https://localhost",
        "https://127.0.0.1",
        "https://10.0.0.5",
        "https://169.254.169.254",
        "https://[::1]",
        "https://user:pw@mastodon.social",
        "https://mastodon.social:8443",
        "https://mastodon.social/path",
        "https://intranet",
    ],
)
async def test_netguard_rejects_unsafe_urls(url: str) -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_public_https_url(url, await _resolve_to("93.184.216.34"))


@pytest.mark.asyncio
async def test_netguard_rejects_private_resolution_and_accepts_public() -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_public_https_url(
            "https://evil.example", await _resolve_to("93.184.216.34", "192.168.1.9")
        )
    with pytest.raises(UnsafeUrlError):
        await validate_public_https_url(
            "https://evil.example", await _resolve_to("::ffff:10.0.0.1")
        )
    origin, host = await validate_public_https_url(
        "https://Mastodon.Example/", await _resolve_to("93.184.216.34")
    )
    assert (origin, host) == ("https://mastodon.example", "mastodon.example")


# ---------------------------------------------------------------- text helpers


def test_grapheme_length_counts_clusters() -> None:
    assert grapheme_length("hello") == 5
    assert grapheme_length("é") == 1  # combining accent
    assert grapheme_length("\U0001f468‍\U0001f469‍\U0001f467") == 1  # ZWJ family
    assert grapheme_length("\U0001f44d\U0001f3fd") == 1  # skin tone
    assert grapheme_length("\U0001f1fa\U0001f1f8\U0001f1ec\U0001f1e7") == 2  # two flags
    assert grapheme_length("a\r\nb") == 3


def test_link_facets_use_utf8_byte_offsets() -> None:
    text = "café \U0001f600 see https://example.com/a?b=1, ok"
    facets = link_facets(text)
    assert len(facets) == 1
    start, end = facets[0]["index"]["byteStart"], facets[0]["index"]["byteEnd"]
    assert text.encode()[start:end] == b"https://example.com/a?b=1"
    assert facets[0]["features"][0]["uri"] == "https://example.com/a?b=1"
    assert start > len(text[: text.index("https")])  # multi-byte chars shift offsets


def test_precheck_blocks_overlong_bluesky_posts() -> None:
    with pytest.raises(ProviderError) as info:
        _precheck("bluesky", ["x" * 301])
    assert info.value.code == "content_too_long"
    _precheck("bluesky", ["é" * 300])  # 300 graphemes, 600 code points
    with pytest.raises(ProviderError):
        _precheck("mastodon", [" "])


def test_quiet_hours_window_wraps_midnight() -> None:
    inside = datetime(2026, 1, 1, 23, 30, tzinfo=UTC)
    assert quiet_hours_end(inside, "22:00-07:00") == datetime(2026, 1, 2, 7, 0, tzinfo=UTC)
    early = datetime(2026, 1, 1, 3, 0, tzinfo=UTC)
    assert quiet_hours_end(early, "22:00-07:00") == datetime(2026, 1, 1, 7, 0, tzinfo=UTC)
    assert quiet_hours_end(datetime(2026, 1, 1, 12, 0, tzinfo=UTC), "22:00-07:00") is None
    assert quiet_hours_end(inside, None) is None


def test_pkce_pair_is_s256() -> None:
    verifier, challenge = pkce_pair()
    expected = base64.urlsafe_b64encode(__import__("hashlib").sha256(verifier.encode()).digest())
    assert challenge == expected.rstrip(b"=").decode()


# ---------------------------------------------------------------- Mastodon


def _client(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


@pytest.mark.asyncio
async def test_mastodon_post_sends_idempotency_key_and_reply_id() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"id": "111", "url": "https://m.example/@a/111"})

    async with _client(handler) as http:
        channel = MastodonChannel(MastodonClient(http, "https://m.example"), "tok")
        receipt = await channel.post("hello", "pub-1", None)
        await channel.post("two", "pub-1:1", receipt)
    assert seen[0].headers["Idempotency-Key"] == "pub-1"
    assert seen[0].headers["Authorization"] == "Bearer tok"
    assert json.loads(seen[1].content)["in_reply_to_id"] == "111"
    assert receipt.url == "https://m.example/@a/111"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "headers", "kind", "retry"),
    [
        (401, {}, "auth", None),
        (429, {"Retry-After": "120"}, "rate_limited", 120),
        (429, {"Retry-After": "99999"}, "rate_limited", 3600),
        (503, {}, "transient", None),
        (422, {}, "permanent", None),
    ],
)
async def test_mastodon_error_classification(status, headers, kind, retry) -> None:
    async with _client(lambda _r: httpx.Response(status, headers=headers, json={})) as http:
        channel = MastodonChannel(MastodonClient(http, "https://m.example"), "tok")
        with pytest.raises(ProviderError) as info:
            await channel.post("x", "k", None)
    assert info.value.kind == kind
    assert info.value.retry_after == retry


@pytest.mark.asyncio
async def test_network_failure_is_transient_and_does_not_follow_redirects() -> None:
    def boom(_request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("down")

    async with _client(boom) as http:
        with pytest.raises(ProviderError) as info:
            await MastodonChannel(MastodonClient(http, "https://m.example"), "t").post(
                "x", "k", None
            )
    assert info.value.kind == "transient"
    async with _client(
        lambda _r: httpx.Response(302, headers={"Location": "http://10.0.0.1/"})
    ) as http:
        with pytest.raises(ProviderError) as info:
            await MastodonChannel(MastodonClient(http, "https://m.example"), "t").post(
                "x", "k", None
            )
    assert info.value.kind == "permanent"


@pytest.mark.asyncio
async def test_mastodon_metrics_come_from_the_api_only() -> None:
    body = {"favourites_count": 3, "reblogs_count": 2, "replies_count": 1}
    async with _client(lambda _r: httpx.Response(200, json=body)) as http:
        channel = MastodonChannel(MastodonClient(http, "https://m.example"), "t")
        metrics, provenance = await channel.metrics(Receipt(id="9"))
    assert metrics == {"likes": 3, "reposts": 2, "replies": 1}
    assert provenance["endpoint"] == "GET /api/v1/statuses/9"
    async with _client(lambda _r: httpx.Response(200, json={"favourites_count": 3})) as http:
        with pytest.raises(ProviderError):
            await MastodonChannel(MastodonClient(http, "https://m.example"), "t").metrics(
                Receipt(id="9")
            )


@pytest.mark.asyncio
async def test_mastodon_oauth_registration_and_exchange() -> None:
    calls: list[tuple[str, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        form = dict(httpx.QueryParams(request.content.decode()))
        calls.append((request.url.path, form))
        if request.url.path == "/api/v1/apps":
            return httpx.Response(200, json={"client_id": "cid", "client_secret": "csec"})
        if request.url.path == "/oauth/token":
            return httpx.Response(200, json={"access_token": "atok"})
        return httpx.Response(200, json={"id": "7", "acct": "me", "display_name": "Me"})

    async with _client(handler) as http:
        client = MastodonClient(http, "https://m.example")
        assert await client.register_app("https://aura.test/cb") == ("cid", "csec")
        assert (
            await client.exchange_code("cid", "csec", "https://aura.test/cb", "code", "ver")
            == "atok"
        )
        account = await client.verify_credentials("atok")
    assert (
        calls[0][1]["scopes"]
        == "read:accounts read:statuses read:notifications write:statuses write:media"
    )
    assert calls[1][1]["code_verifier"] == "ver"
    assert (account.account_id, account.handle) == ("7", "me")
    url = client.authorize_url("cid", "https://aura.test/cb", "st", "chal")
    assert "code_challenge_method=S256" in url and "state=st" in url


# ---------------------------------------------------------------- Bluesky


@pytest.mark.asyncio
async def test_bluesky_create_record_with_facets_and_thread_refs() -> None:
    bodies: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content)
        bodies.append(payload)
        n = len(bodies)
        return httpx.Response(
            200, json={"uri": f"at://did:plc:x/app.bsky.feed.post/r{n}", "cid": f"cid{n}"}
        )

    async with _client(handler) as http:
        channel = BlueskyChannel(
            BlueskyClient(http, "https://bsky.social"), "acc", "did:plc:x", "me.bsky.social"
        )
        first = await channel.post("read https://example.com now", "k", None)
        second = await channel.post("part two", "k2", first, first)
        third = await channel.post("part three", "k3", second, first)
    assert bodies[0]["repo"] == "did:plc:x" and bodies[0]["collection"] == "app.bsky.feed.post"
    assert bodies[0]["record"]["facets"][0]["index"] == {"byteStart": 5, "byteEnd": 24}
    assert "reply" not in bodies[0]["record"]
    assert bodies[2]["record"]["reply"] == {
        "root": {"uri": first.uri, "cid": "cid1"},
        "parent": {"uri": second.uri, "cid": "cid2"},
    }
    assert third.url == "https://bsky.app/profile/me.bsky.social/post/r3"


@pytest.mark.asyncio
async def test_bluesky_session_refresh_and_failure_marks_auth() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"] == "Bearer old-refresh"
        return httpx.Response(
            200, json={"accessJwt": "a", "refreshJwt": "new-refresh", "did": "did:plc:x"}
        )

    async with _client(handler) as http:
        data = await BlueskyClient(http, "https://bsky.social").refresh_session("old-refresh")
    assert data["refreshJwt"] == "new-refresh"
    async with _client(lambda _r: httpx.Response(400, json={"error": "ExpiredToken"})) as http:
        with pytest.raises(ProviderError) as info:
            await BlueskyClient(http, "https://bsky.social").refresh_session("x")
    assert info.value.kind == "auth"


@pytest.mark.asyncio
async def test_bluesky_create_session_rejects_bad_password_without_leaking_it() -> None:
    async with _client(
        lambda _r: httpx.Response(401, json={"error": "AuthenticationRequired"})
    ) as http:
        with pytest.raises(ProviderError) as info:
            await BlueskyClient(http, "https://bsky.social").create_session(
                "me", "hunter2-app-pass"
            )
    assert "hunter2" not in repr(info.value) and info.value.code == "invalid_credentials"


@pytest.mark.asyncio
async def test_bluesky_overlong_post_never_hits_the_network() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        raise AssertionError("network must not be called")

    async with _client(handler) as http:
        channel = BlueskyChannel(BlueskyClient(http, "https://bsky.social"), "a", "did:plc:x", "h")
        with pytest.raises(ProviderError) as info:
            await channel.post("y" * 301, "k", None)
    assert info.value.code == "content_too_long"


@pytest.mark.asyncio
async def test_bluesky_metrics_from_get_posts() -> None:
    body = {"posts": [{"likeCount": 5, "repostCount": 1, "replyCount": 0}]}
    async with _client(lambda _r: httpx.Response(200, json=body)) as http:
        channel = BlueskyChannel(BlueskyClient(http, "https://bsky.social"), "a", "did:plc:x", "h")
        metrics, provenance = await channel.metrics(Receipt(id="at://x", uri="at://x"))
    assert metrics == {"likes": 5, "reposts": 1, "replies": 0}
    assert provenance["provider"] == "bluesky"
