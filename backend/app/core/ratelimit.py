"""Valkey token-bucket rate limiting.

Failure policy when Valkey is unreachable: development fails open (availability while
iterating); production fails closed for mutating methods (503) and open for safe reads, so a
cache outage cannot be used to bypass write throttling while the read API stays available.
"""

from dataclasses import dataclass

from redis.asyncio import Redis
from redis.exceptions import RedisError

from app.core.cache import platform_key
from app.core.config import Settings

SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})

# KEYS[1] bucket; ARGV: capacity, refill per second, cost. Time comes from the server clock.
BUCKET_SCRIPT = """
local t = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then tokens = capacity; ts = now end
tokens = math.min(capacity, tokens + math.max(0, now - ts) * rate)
local allowed = 0
local retry = 0
if tokens >= cost then tokens = tokens - cost; allowed = 1
else retry = math.ceil((cost - tokens) / rate) end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
redis.call('EXPIRE', KEYS[1], math.ceil(capacity / rate) + 1)
return {allowed, retry}
"""


@dataclass(frozen=True)
class RateDecision:
    allowed: bool
    retry_after_seconds: int = 0
    degraded: bool = False


def route_class(method: str, path: str) -> str:
    if path.startswith("/api/v1/browser-session"):
        return "auth"
    if path.startswith("/api/v1/public/"):
        return "public"
    if path == "/mcp" or path.startswith("/mcp/"):
        # The MCP endpoint is metered per access token; each tool call then hits the
        # ordinary API routes, which apply their own read/write classes.
        return "read"
    return "read" if method in SAFE_METHODS else "write"


def limit_for(settings: Settings, klass: str) -> int:
    return {
        "auth": settings.rate_limit_auth_per_minute,
        "write": settings.rate_limit_write_per_minute,
        "public": settings.rate_limit_public_per_minute,
        "beta": settings.beta_rate_ip_per_minute,
    }.get(klass, settings.rate_limit_read_per_minute)


async def consume(
    client: Redis, settings: Settings, subject: str, klass: str, method: str
) -> RateDecision:
    """Consume one token for ``subject`` (a client IP or a verified-identity digest)."""
    per_minute = limit_for(settings, klass)
    safe_subject = "".join(ch if ch.isalnum() or ch in ".-_" else "_" for ch in subject)[:64]
    key = platform_key("rl", f"{klass}-{safe_subject}")
    try:
        allowed, retry = await client.eval(  # type: ignore[misc]
            BUCKET_SCRIPT, 1, key, per_minute, per_minute / 60.0, 1
        )
    except (RedisError, OSError):
        if settings.environment == "production" and method not in SAFE_METHODS:
            return RateDecision(False, 5, degraded=True)
        return RateDecision(True, degraded=True)
    return RateDecision(bool(allowed), int(retry))
