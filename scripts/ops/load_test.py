"""Small public-endpoint load generator (httpx, no authenticated or write traffic).

Executed inside the backend image by scripts/ops/load-test.sh; stdlib + httpx only.
Prints per-endpoint and overall request counts, latency p50/p95/p99 and error rate, and exits
non-zero when the error rate or p95 exceeds the configured budget.
"""

from __future__ import annotations

import argparse
import asyncio
import itertools
import ssl
import sys
import time
from dataclasses import dataclass, field

import httpx


@dataclass
class Stats:
    ok: int = 0
    throttled: int = 0  # HTTP 429: the platform's own rate limiter, not an outage
    errors: int = 0
    latencies: list[float] = field(default_factory=list)
    statuses: dict[str, int] = field(default_factory=dict)


def percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, round(pct / 100 * len(ordered) + 0.5) - 1))
    return ordered[index]


def build_targets(slug: str) -> list[tuple[str, str, set[int]]]:
    # (name, path, accepted statuses). /l/<slug> redirects (3xx) for a real link, 404 otherwise.
    return [
        ("health", "/api/v1/health/live", {200}),
        ("ready", "/api/v1/health/ready", {200}),
        ("plans", "/api/v1/plans", {200}),
        ("console", "/", {200}),
        ("short-link", f"/l/{slug}", {301, 302, 303, 307, 308, 404}),
    ]


async def worker(
    client: httpx.AsyncClient,
    base: str,
    targets: list[tuple[str, str, set[int]]],
    stats: dict[str, Stats],
    deadline: float,
    cycle: itertools.count,
) -> None:
    while time.monotonic() < deadline:
        name, path, accepted = targets[next(cycle) % len(targets)]
        entry = stats[name]
        started = time.perf_counter()
        try:
            response = await client.get(base + path, follow_redirects=False)
            status = response.status_code
            await response.aread()
        except httpx.HTTPError:
            entry.errors += 1
            entry.statuses["exc"] = entry.statuses.get("exc", 0) + 1
            continue
        entry.latencies.append((time.perf_counter() - started) * 1000)
        entry.statuses[str(status)] = entry.statuses.get(str(status), 0) + 1
        if status == 429:
            entry.throttled += 1
        elif status in accepted:
            entry.ok += 1
        else:
            entry.errors += 1


def report(stats: dict[str, Stats], elapsed: float) -> tuple[float, float]:
    header = f"{'endpoint':<12}{'requests':>9}{'rps':>8}{'p50ms':>9}{'p95ms':>9}{'p99ms':>9}{'429':>7}{'errors':>8}  statuses"
    print(header)
    all_lat: list[float] = []
    total = errors = throttled = 0
    for name, entry in stats.items():
        count = entry.ok + entry.errors + entry.throttled
        total += count
        errors += entry.errors
        throttled += entry.throttled
        all_lat += entry.latencies
        print(
            f"{name:<12}{count:>9}{count / elapsed:>8.1f}"
            f"{percentile(entry.latencies, 50):>9.1f}{percentile(entry.latencies, 95):>9.1f}"
            f"{percentile(entry.latencies, 99):>9.1f}{entry.throttled:>7}{entry.errors:>8}  {entry.statuses}"
        )
    p95 = percentile(all_lat, 95)
    rate = errors / total * 100 if total else 100.0
    print(
        f"{'ALL':<12}{total:>9}{total / elapsed:>8.1f}{percentile(all_lat, 50):>9.1f}"
        f"{p95:>9.1f}{percentile(all_lat, 99):>9.1f}{throttled:>7}{errors:>8}"
    )
    print(
        f"error rate {rate:.2f}% (429 throttling excluded: {throttled} of {total} requests)"
    )
    return rate, p95


async def run(args: argparse.Namespace) -> int:
    targets = build_targets(args.slug)
    stats = {name: Stats() for name, _, _ in targets}
    verify: ssl.SSLContext | bool = True
    if args.ca_file:
        verify = ssl.create_default_context(cafile=args.ca_file)
    elif args.insecure:
        verify = False
    limits = httpx.Limits(
        max_connections=args.concurrency, max_keepalive_connections=args.concurrency
    )
    timeout = httpx.Timeout(args.timeout)
    async with httpx.AsyncClient(
        verify=verify, limits=limits, timeout=timeout
    ) as client:
        # Warm-up request also proves reachability before 60 s of load is generated.
        try:
            probe = await client.get(args.base + "/api/v1/health/live")
        except httpx.HTTPError as exc:
            print(
                f"target unreachable: {exc.__class__.__name__}: {exc}", file=sys.stderr
            )
            return 2
        print(
            f"target {args.base} reachable (health {probe.status_code}); "
            f"{args.concurrency} workers for {args.duration}s"
        )
        cycle = itertools.count()
        start = time.monotonic()
        deadline = start + args.duration
        await asyncio.gather(
            *(
                worker(client, args.base, targets, stats, deadline, cycle)
                for _ in range(args.concurrency)
            )
        )
        elapsed = time.monotonic() - start
    rate, p95 = report(stats, elapsed)
    failed = False
    if rate > args.max_error_rate:
        print(
            f"FAIL: error rate {rate:.2f}% exceeds {args.max_error_rate}%",
            file=sys.stderr,
        )
        failed = True
    if p95 > args.max_p95_ms:
        print(f"FAIL: p95 {p95:.0f} ms exceeds {args.max_p95_ms} ms", file=sys.stderr)
        failed = True
    print("RESULT: " + ("FAILED" if failed else "within budget"))
    return 1 if failed else 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    parser.add_argument("--concurrency", type=int, default=50)
    parser.add_argument("--duration", type=int, default=60)
    parser.add_argument("--timeout", type=float, default=10.0)
    parser.add_argument("--slug", default="load-test-missing")
    parser.add_argument("--ca-file", default="")
    parser.add_argument("--insecure", action="store_true")
    parser.add_argument("--max-error-rate", type=float, default=1.0)
    parser.add_argument("--max-p95-ms", type=float, default=2000.0)
    args = parser.parse_args()
    args.base = args.base.rstrip("/")
    return asyncio.run(run(args))


if __name__ == "__main__":
    raise SystemExit(main())
