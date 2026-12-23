"""SSRF guard for user-supplied instance/service URLs (Mastodon instance, Bluesky PDS).

HTTPS only, no credentials/query/fragment/custom port, and every resolved address must be a
public (globally routable) IP. The check is repeated before each outbound batch. Limitation:
the HTTP client resolves again at connect time, so a rebinding window remains; deployments that
need stronger guarantees should egress through a filtering proxy (documented in PUBLISHING.md).
"""

import asyncio
import ipaddress
import socket
from collections.abc import Awaitable, Callable
from urllib.parse import urlparse

Resolver = Callable[[str], Awaitable[list[str]]]


class UnsafeUrlError(ValueError):
    def __init__(self, code: str = "instance_url_not_permitted") -> None:
        self.code = code
        super().__init__(code)


async def system_resolver(host: str) -> list[str]:
    loop = asyncio.get_running_loop()
    infos = await loop.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    return sorted({str(info[4][0]) for info in infos})


def normalize_origin(url: str) -> tuple[str, str]:
    """Return (origin, host) for an https URL, rejecting anything but a bare origin."""
    parsed = urlparse(url.strip())
    if parsed.scheme != "https" or not parsed.hostname:
        raise UnsafeUrlError("instance_url_must_be_https")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise UnsafeUrlError
    if parsed.path not in ("", "/") or parsed.port not in (None, 443):
        raise UnsafeUrlError
    host = parsed.hostname.lower().rstrip(".")
    if host == "localhost" or "." not in host and ":" not in host:
        raise UnsafeUrlError
    return f"https://{host}", host


def _is_public(address: str) -> bool:
    try:
        ip = ipaddress.ip_address(address.split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast


async def validate_public_https_url(
    url: str, resolver: Resolver = system_resolver
) -> tuple[str, str]:
    origin, host = normalize_origin(url)
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None:
        addresses = [str(literal)]
    else:
        try:
            addresses = await resolver(host)
        except OSError as exc:
            raise UnsafeUrlError("instance_unresolvable") from exc
    if not addresses or not all(_is_public(address) for address in addresses):
        raise UnsafeUrlError
    return origin, host
