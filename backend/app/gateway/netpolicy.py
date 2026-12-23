"""Provider base_url validation (SSRF guard). Hosts come from provider records only."""

import ipaddress
from collections.abc import Collection
from urllib.parse import urlparse


class BaseUrlError(ValueError):
    pass


def validate_base_url(
    url: str,
    *,
    allow_private_hosts: bool,
    production: bool,
    internal_hosts: Collection[str] = (),
) -> str:
    """Validate a provider base URL. DNS names are not resolved (documented limitation)."""
    parsed = urlparse(url.strip())
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise BaseUrlError("base_url must be an absolute http(s) URL")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise BaseUrlError("base_url cannot contain credentials, a query or a fragment")
    host = parsed.hostname.lower()
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        address = None
    if address is not None and (
        address.is_link_local or address.is_multicast or address.is_unspecified
    ):
        raise BaseUrlError("base_url host is not permitted")
    # internal_hosts are exact operator-configured service names (compose "ollama"); anything else
    # that is not an IP literal or localhost is a public name and needs HTTPS in production.
    internal = address is None and host in {h.strip().lower() for h in internal_hosts}
    private = (
        host == "localhost"
        or internal
        or (address is not None and (address.is_loopback or address.is_private))
    )
    if private and not allow_private_hosts:
        raise BaseUrlError("private or loopback provider hosts are disabled in this deployment")
    if production and parsed.scheme != "https" and not private:
        raise BaseUrlError("production remote providers must use HTTPS")
    return url.strip().rstrip("/")
