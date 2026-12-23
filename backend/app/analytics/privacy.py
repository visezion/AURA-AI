"""Pure privacy and validation helpers for the first-party collector (no I/O).

Nothing here stores or logs a raw IP address or user agent. Visitor identity is an irreversible
hash ``H(salt_day, site_id, ip_prefix, ua_family)`` where the salt rotates daily and is discarded
after use, so visitors cannot be linked across days or across sites.
"""

import hashlib
import ipaddress
import re
from collections.abc import Iterable, Mapping
from typing import Any
from urllib.parse import parse_qsl, urlsplit
from uuid import UUID

SITE_KEY_PATTERN = re.compile(r"^ak_[A-Za-z0-9_-]{24}$")
EVENT_NAME_PATTERN = re.compile(r"^[A-Za-z0-9_. -]{1,64}$")
PROP_KEY_PATTERN = re.compile(r"^[a-z0-9_]{1,32}$")
DOMAIN_PATTERN = re.compile(
    r"^(?:\*\.)?(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$"
)
UTM_FIELDS = ("utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "utm_id")
MAX_PROPS = 5
MAX_PROP_VALUE_LENGTH = 100
MAX_UTM_LENGTH = 120
MAX_PATH_LENGTH = 300

BOT_PATTERN = re.compile(
    r"bot|crawl|spider|slurp|scrap|fetch|headless|phantom|puppeteer|playwright|selenium|"
    r"lighthouse|pagespeed|preview|monitor|uptime|checker|validator|facebookexternalhit|"
    r"curl/|wget/|python-|go-http|java/|okhttp|libwww|httpclient|axios|node-fetch|postman",
    re.IGNORECASE,
)


def is_bot(user_agent: str | None) -> bool:
    """UA heuristic: an empty or implausibly short agent, or a known automation marker."""
    if not user_agent or len(user_agent.strip()) < 10:
        return True
    return BOT_PATTERN.search(user_agent) is not None


def ua_family(user_agent: str | None) -> str:
    """Coarse browser family only; the full user agent is never hashed or stored."""
    agent = (user_agent or "").lower()
    for marker, family in (
        ("edg/", "edge"),
        ("opr/", "opera"),
        ("firefox/", "firefox"),
        ("chrome/", "chrome"),
        ("crios/", "chrome"),
        ("safari/", "safari"),
    ):
        if marker in agent:
            return family
    return "other"


def privacy_signal(headers: Mapping[str, str]) -> bool:
    """True when the browser sent Do Not Track or Global Privacy Control."""
    return headers.get("dnt", "").strip() == "1" or headers.get("sec-gpc", "").strip() == "1"


def ip_prefix(ip: str) -> str:
    """Truncate to /24 (IPv4) or /48 (IPv6); unparseable input collapses to a constant."""
    try:
        address = ipaddress.ip_address(ip.strip())
    except ValueError:
        return "unknown"
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    bits = 24 if address.version == 4 else 48
    return str(ipaddress.ip_network(f"{address}/{bits}", strict=False).network_address)


def visitor_hash(salt: str, site_id: UUID, ip: str, user_agent: str | None) -> str:
    material = f"{salt}|{site_id}|{ip_prefix(ip)}|{ua_family(user_agent)}"
    return hashlib.sha256(material.encode()).hexdigest()[:32]


def ip_digest(salt: str, ip: str) -> str:
    """Salted, truncated digest used only as a short-lived rate-limit subject."""
    return hashlib.sha256(f"rl|{salt}|{ip}".encode()).hexdigest()[:24]


def normalize_domains(domains: Iterable[str]) -> list[str]:
    cleaned: list[str] = []
    for raw in domains:
        value = raw.strip().lower().rstrip(".")
        bare = value.removeprefix("*.")
        if not DOMAIN_PATTERN.fullmatch(value) or ("." not in bare and value != "localhost"):
            raise ValueError(f"invalid domain: {raw!r}")
        if value not in cleaned:
            cleaned.append(value)
    if not cleaned or len(cleaned) > 10:
        raise ValueError("between 1 and 10 domains are required")
    return cleaned


def host_allowed(host: str | None, domains: Iterable[str]) -> bool:
    """Exact hostname match, or ``*.example.com`` for subdomains (not the apex itself)."""
    if not host:
        return False
    host = host.lower().rstrip(".")
    for domain in domains:
        if domain.startswith("*."):
            if host.endswith(domain[1:]) and len(host) > len(domain) - 1:
                return True
        elif host == domain:
            return True
    return False


def url_host(value: str | None) -> str | None:
    if not value:
        return None
    try:
        return urlsplit(value).hostname
    except ValueError:
        return None


def origin_host(origin: str | None) -> str | None:
    if not origin or origin == "null":
        return None
    return url_host(origin)


def clean_path(url: str) -> str | None:
    """Path only: query string and fragment are discarded (they may carry tokens or PII)."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return None
    path = parts.path or "/"
    return path[:MAX_PATH_LENGTH]


def referrer_host(referrer: str | None, own_domains: Iterable[str]) -> str | None:
    host = url_host(referrer)
    if not host or host_allowed(host, own_domains):
        return None
    return host[:255]


def utm_from(url: str, body: Mapping[str, Any]) -> dict[str, str | None]:
    """UTM parameters from explicit body fields first, then the page URL's query string."""
    try:
        query = dict(parse_qsl(urlsplit(url).query, keep_blank_values=False))
    except ValueError:
        query = {}
    result: dict[str, str | None] = {}
    for field in UTM_FIELDS:
        raw = body.get(field)
        if not isinstance(raw, str) or not raw.strip():
            raw = query.get(field)
        result[field] = (
            raw.strip()[:MAX_UTM_LENGTH] if isinstance(raw, str) and raw.strip() else None
        )
    return result


def clean_props(raw: Any, allowlist: Iterable[str]) -> dict[str, str | int | float | bool] | None:
    """Keep only allow-listed keys with small scalar values; everything else is discarded."""
    if not isinstance(raw, dict):
        return None
    allowed = set(allowlist)
    props: dict[str, str | int | float | bool] = {}
    for key, value in raw.items():
        if len(props) >= MAX_PROPS:
            break
        if key not in allowed or not PROP_KEY_PATTERN.fullmatch(str(key)):
            continue
        if isinstance(value, bool | int | float):
            props[key] = value
        elif isinstance(value, str):
            props[key] = value[:MAX_PROP_VALUE_LENGTH]
    return props or None
