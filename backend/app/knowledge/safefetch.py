# ruff: noqa: ASYNC109 - connector method signatures are fixed by httpcore
"""SSRF-guarded HTTP fetching with robots.txt support.

Every hop (initial request and each redirect) is validated: http/https only, no credentials in
the URL, and every address the host resolves to must be globally routable (loopback, private,
link-local, cloud-metadata, multicast and reserved ranges are refused; one bad address refuses
the host). The production transport also validates at connect time, so a DNS answer that
changes between the check and the connection (rebinding) cannot reach a private address.
Fetched content is untrusted data and is only ever treated as text to index.
"""

import asyncio
import ipaddress
import re
import socket
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from urllib.parse import urljoin, urlsplit, urlunsplit
from urllib.robotparser import RobotFileParser

import httpcore
import httpx

USER_AGENT = "AURA-AI-KnowledgeBot/1.0"
MAX_REDIRECTS = 5
DEFAULT_ALLOWED_TYPES = frozenset(
    {
        "text/html",
        "application/xhtml+xml",
        "text/plain",
        "text/markdown",
        "text/x-markdown",
        "application/pdf",
    }
)
ROBOTS_MAX_BYTES = 512 * 1024
_METADATA_HOSTS = frozenset({"metadata.google.internal", "metadata", "instance-data"})


class FetchError(Exception):
    """Normalized fetch failure. ``code`` is safe to store and show; ``retryable`` hints retry."""

    def __init__(self, code: str, *, retryable: bool = False, retry_after: float | None = None):
        self.code = code
        self.retryable = retryable
        self.retry_after = retry_after
        super().__init__(code)


@dataclass(frozen=True)
class FetchResult:
    url: str
    status: int
    content_type: str
    body: bytes


Resolver = Callable[[str, int], Awaitable[list[str]]]


async def default_resolver(host: str, port: int) -> list[str]:
    loop = asyncio.get_running_loop()
    try:
        infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise FetchError("dns_failed", retryable=True) from exc
    return sorted({info[4][0] for info in infos})


_NAT64 = ipaddress.ip_network("64:ff9b::/96")


def _unwrap(address: ipaddress.IPv4Address | ipaddress.IPv6Address):
    """Reduce IPv4-mapped, 6to4 and NAT64 forms to the embedded IPv4 address."""
    if isinstance(address, ipaddress.IPv6Address):
        if address.ipv4_mapped is not None:
            return address.ipv4_mapped
        if address.sixtofour is not None:
            return address.sixtofour
        if address in _NAT64:
            return ipaddress.IPv4Address(int(address) & 0xFFFFFFFF)
    return address


def is_public_address(value: str) -> bool:
    try:
        address = _unwrap(ipaddress.ip_address(value.split("%", 1)[0]))
    except ValueError:
        return False
    return address.is_global and not address.is_multicast


def is_permitted_address(value: str, *, allow_private: bool) -> bool:
    """Public addresses always; private/loopback only when allowed. Link-local (cloud metadata),
    unspecified, multicast and reserved ranges are refused in every mode."""
    if is_public_address(value):
        return True
    if not allow_private:
        return False
    try:
        address = _unwrap(ipaddress.ip_address(value.split("%", 1)[0]))
    except ValueError:
        return False
    if address.is_link_local or address.is_unspecified or address.is_multicast:
        return False
    return address.is_private and not address.is_reserved


def validate_url_syntax(url: str) -> tuple[str, str, int]:
    """Return (scheme, host, port) or raise ``FetchError('invalid_url')``."""
    if len(url) > 2048 or any(ord(c) <= 32 or c == "\\" for c in url):
        raise FetchError("invalid_url")
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError as exc:
        raise FetchError("invalid_url") from exc
    if parts.scheme not in {"http", "https"} or not parts.hostname:
        raise FetchError("invalid_url")
    if parts.username or parts.password:
        raise FetchError("invalid_url")
    host = parts.hostname.rstrip(".").lower()
    if not re.fullmatch(r"[a-z0-9_.:-]+", host):  # ASCII only; IDN hosts must be punycode
        raise FetchError("invalid_url")
    if host in _METADATA_HOSTS or host == "localhost" or host.endswith(".localhost"):
        raise FetchError("ssrf_blocked")
    return parts.scheme, host, port or (443 if parts.scheme == "https" else 80)


async def assert_public_host(
    host: str, port: int, resolver: Resolver = default_resolver, *, allow_private: bool = False
) -> str:
    """Resolve and require every address to be public; returns the first (for pinning)."""
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        addresses = await resolver(host, port)
    else:
        addresses = [str(literal)]
    if not addresses or not all(
        is_permitted_address(a, allow_private=allow_private) for a in addresses
    ):
        raise FetchError("ssrf_blocked")
    return addresses[0]


class GuardedNetworkBackend(httpcore.AsyncNetworkBackend):
    """Resolves, validates and connects to the validated IP; TLS still verifies the hostname."""

    def __init__(
        self, resolver: Resolver = default_resolver, *, allow_private: bool = False
    ) -> None:
        self._inner = httpcore.AnyIOBackend()
        self._resolver = resolver
        self._allow_private = allow_private

    async def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        try:
            ip = await assert_public_host(
                host, port, self._resolver, allow_private=self._allow_private
            )
        except FetchError as exc:
            raise httpcore.ConnectError(exc.code) from exc
        return await self._inner.connect_tcp(
            ip, port, timeout=timeout, local_address=local_address, socket_options=socket_options
        )

    async def connect_unix_socket(self, path, timeout=None, socket_options=None):
        raise httpcore.ConnectError("unix_sockets_not_allowed")

    async def sleep(self, seconds: float) -> None:
        await self._inner.sleep(seconds)


def build_guarded_client(
    timeout_seconds: float,
    resolver: Resolver = default_resolver,
    *,
    allow_private: bool = False,
    headers: dict[str, str] | None = None,
) -> httpx.AsyncClient:
    transport = httpx.AsyncHTTPTransport(retries=0)
    transport._pool = httpcore.AsyncConnectionPool(  # noqa: SLF001 - pinned httpx 0.28.1
        ssl_context=httpx.create_ssl_context(),
        max_connections=10,
        max_keepalive_connections=5,
        keepalive_expiry=15.0,
        network_backend=GuardedNetworkBackend(resolver, allow_private=allow_private),
    )
    return httpx.AsyncClient(
        transport=transport,
        timeout=httpx.Timeout(timeout_seconds, connect=min(5.0, timeout_seconds)),
        follow_redirects=False,
        trust_env=False,
        headers={"User-Agent": USER_AGENT, "Accept-Language": "*"} if headers is None else headers,
    )


def normalize_page_url(url: str) -> str:
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    netloc = host if parts.port is None else f"{host}:{parts.port}"
    return urlunsplit((parts.scheme, netloc, parts.path or "/", parts.query, ""))


def same_site(a: str, b: str) -> bool:
    def key(u: str) -> tuple[str, int | None]:
        parts = urlsplit(u)
        host = (parts.hostname or "").lower().removeprefix("www.")
        return host, parts.port

    return key(a) == key(b)


class SafeFetcher:
    def __init__(
        self,
        client: httpx.AsyncClient,
        *,
        max_bytes: int,
        resolver: Resolver = default_resolver,
        allowed_types: frozenset[str] = DEFAULT_ALLOWED_TYPES,
        max_redirects: int = MAX_REDIRECTS,
    ) -> None:
        self._client = client
        self._max_bytes = max_bytes
        self._resolver = resolver
        self._allowed_types = allowed_types
        self._max_redirects = min(max_redirects, MAX_REDIRECTS)
        self._robots: dict[str, RobotFileParser | None] = {}

    async def fetch(
        self, url: str, *, max_bytes: int | None = None, allowed_types: frozenset[str] | None = None
    ) -> FetchResult:
        limit = max_bytes or self._max_bytes
        types = allowed_types if allowed_types is not None else self._allowed_types
        current = url
        for _hop in range(self._max_redirects + 1):
            _scheme, host, port = validate_url_syntax(current)
            await assert_public_host(host, port, self._resolver)
            try:
                async with self._client.stream(
                    "GET",
                    current,
                    headers={"User-Agent": USER_AGENT},
                    follow_redirects=False,
                ) as response:
                    if response.is_redirect:
                        location = response.headers.get("location")
                        if not location:
                            raise FetchError("bad_redirect")
                        current = urljoin(current, location)
                        continue
                    self._raise_for_status(response)
                    content_type = (
                        response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
                    )
                    if content_type not in types:
                        raise FetchError("content_type_not_allowed")
                    declared = response.headers.get("content-length")
                    if declared and declared.isdigit() and int(declared) > limit:
                        raise FetchError("response_too_large")
                    body = bytearray()
                    async for part in response.aiter_bytes():
                        body.extend(part)
                        if len(body) > limit:
                            raise FetchError("response_too_large")
                    return FetchResult(current, response.status_code, content_type, bytes(body))
            except FetchError:
                raise
            except httpx.TimeoutException as exc:
                raise FetchError("fetch_timeout", retryable=True) from exc
            except httpx.ConnectError as exc:
                if "ssrf_blocked" in str(exc):
                    raise FetchError("ssrf_blocked") from exc
                raise FetchError("fetch_unreachable", retryable=True) from exc
            except httpx.HTTPError as exc:
                raise FetchError("fetch_transport_error", retryable=True) from exc
        raise FetchError("too_many_redirects")

    @staticmethod
    def _raise_for_status(response: httpx.Response) -> None:
        status = response.status_code
        if status < 400:
            return
        retry_after: float | None = None
        raw = response.headers.get("retry-after")
        if raw and raw.isdigit():
            retry_after = float(raw)
        if status == 429 or status >= 500:
            raise FetchError(f"http_{status}", retryable=True, retry_after=retry_after)
        raise FetchError(f"http_{status}")

    async def robots_allows(self, url: str) -> bool:
        """robots.txt for the URL's origin; 4xx means allowed, unreachable/5xx fails closed."""
        parts = urlsplit(url)
        origin = f"{parts.scheme}://{parts.netloc}"
        if origin not in self._robots:
            self._robots[origin] = await self._load_robots(origin)
        parser = self._robots[origin]
        return True if parser is None else parser.can_fetch(USER_AGENT, url)

    def crawl_delay(self, url: str) -> float | None:
        parts = urlsplit(url)
        parser = self._robots.get(f"{parts.scheme}://{parts.netloc}")
        if parser is None:
            return None
        delay = parser.crawl_delay(USER_AGENT)
        return float(delay) if delay is not None else None

    async def _load_robots(self, origin: str) -> RobotFileParser | None:
        try:
            result = await self.fetch(
                f"{origin}/robots.txt",
                max_bytes=ROBOTS_MAX_BYTES,
                allowed_types=frozenset({"text/plain", "text/html", "application/octet-stream"}),
            )
        except FetchError as exc:
            if exc.code.startswith("http_4") or exc.code == "content_type_not_allowed":
                return None  # no usable robots file: everything is allowed
            if exc.code == "ssrf_blocked":
                raise
            parser = RobotFileParser()
            parser.disallow_all = True  # server error or unreachable: do not crawl
            return parser
        parser = RobotFileParser()
        parser.parse(result.body.decode("utf-8", errors="replace").splitlines())
        parser.modified()
        return parser
