"""Bounded retries, timeouts and a per-provider circuit breaker."""

import asyncio
import json
import logging
import random
import time
from collections.abc import Awaitable, Callable
from enum import StrEnum
from typing import Any, Protocol

from app.gateway.contracts import RETRYABLE_ERRORS, ErrorKind, GatewayError

logger = logging.getLogger(__name__)


class CircuitState(StrEnum):
    CLOSED = "closed"
    OPEN = "open"
    HALF_OPEN = "half_open"


class CircuitStateStore(Protocol):
    async def get(self, key: str) -> dict[str, Any] | None: ...

    async def set(self, key: str, value: dict[str, Any], ttl_seconds: int) -> None: ...


class MemoryCircuitStateStore:
    def __init__(self, clock: Callable[[], float] = time.time) -> None:
        self._data: dict[str, tuple[float, dict[str, Any]]] = {}
        self._clock = clock

    async def get(self, key: str) -> dict[str, Any] | None:
        item = self._data.get(key)
        if item is None or item[0] <= self._clock():
            self._data.pop(key, None)
            return None
        return dict(item[1])

    async def set(self, key: str, value: dict[str, Any], ttl_seconds: int) -> None:
        self._data[key] = (self._clock() + ttl_seconds, dict(value))


class ValkeyCircuitStateStore:
    """Valkey-backed state shared across API workers; degrades to process-local on error."""

    def __init__(self, client: Any, fallback: CircuitStateStore | None = None) -> None:
        self._client = client
        self._fallback = fallback or MemoryCircuitStateStore()

    async def get(self, key: str) -> dict[str, Any] | None:
        try:
            raw = await self._client.get(key)
            return json.loads(raw) if raw else None
        except Exception:  # noqa: BLE001 - Valkey outage must not take the gateway down
            logger.warning("circuit store unavailable; using process-local state")
            return await self._fallback.get(key)

    async def set(self, key: str, value: dict[str, Any], ttl_seconds: int) -> None:
        try:
            await self._client.set(key, json.dumps(value), ex=ttl_seconds)
        except Exception:  # noqa: BLE001
            logger.warning("circuit store unavailable; using process-local state")
            await self._fallback.set(key, value, ttl_seconds)


class CircuitBreaker:
    """closed -> open after N consecutive failures -> half_open after the open window.

    A failure while half-open reopens immediately; a success closes. Counter updates are
    read-modify-write (best effort across workers); the breaker is advisory, never a
    correctness boundary.
    """

    def __init__(
        self,
        store: CircuitStateStore,
        *,
        failure_threshold: int = 5,
        open_seconds: int = 30,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._store = store
        self._threshold = failure_threshold
        self._open_seconds = open_seconds
        self._clock = clock

    async def state(self, key: str) -> CircuitState:
        data = await self._store.get(key)
        if not data or not data.get("open_until"):
            return CircuitState.CLOSED
        return CircuitState.OPEN if self._clock() < data["open_until"] else CircuitState.HALF_OPEN

    async def record_success(self, key: str) -> None:
        if await self._store.get(key) is not None:
            await self._store.set(key, {"failures": 0, "open_until": 0}, 1)

    async def record_failure(self, key: str) -> None:
        data = await self._store.get(key) or {"failures": 0, "open_until": 0}
        current = await self.state(key)
        failures = int(data.get("failures", 0)) + 1
        if current is CircuitState.HALF_OPEN or failures >= self._threshold:
            await self._store.set(
                key,
                {"failures": failures, "open_until": self._clock() + self._open_seconds},
                self._open_seconds * 4,
            )
        else:
            await self._store.set(
                key, {"failures": failures, "open_until": 0}, self._open_seconds * 4
            )


async def run_with_retries[T](
    operation: Callable[[], Awaitable[T]],
    *,
    max_retries: int,
    base_delay: float = 0.5,
    max_delay: float = 8.0,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    rng: random.Random | None = None,
) -> tuple[T, int]:
    """Retry only transient/rate_limited errors with exponential backoff and jitter.

    Returns (value, attempts). On failure raises the last GatewayError with `.attempts` set.
    A Retry-After longer than `max_delay` aborts retries so the caller can fail over instead.
    """
    generator = rng or random.Random()  # noqa: S311 - jitter, not security
    attempt = 0
    while True:
        attempt += 1
        try:
            return await operation(), attempt
        except GatewayError as error:
            error.attempts = attempt
            if error.kind not in RETRYABLE_ERRORS or attempt > max_retries:
                raise
            delay = min(max_delay, base_delay * (2 ** (attempt - 1)))
            delay += generator.uniform(0, delay / 2)
            if error.retry_after is not None:
                if error.retry_after > max_delay:
                    raise
                delay = max(delay, error.retry_after)
            await sleep(delay)


def counts_against_circuit(kind: ErrorKind) -> bool:
    return kind not in {ErrorKind.INVALID_REQUEST, ErrorKind.UNSUPPORTED_CAPABILITY}
