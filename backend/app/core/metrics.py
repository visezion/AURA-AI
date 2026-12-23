"""Prometheus metrics. Label values are bounded: never tenant, user or raw path values."""

from prometheus_client import CollectorRegistry, Counter, Histogram

REGISTRY = CollectorRegistry(auto_describe=True)

HTTP_REQUESTS = Counter(
    "aura_http_requests_total",
    "HTTP requests by method, route template and status code.",
    ["method", "route", "status"],
    registry=REGISTRY,
)
HTTP_LATENCY = Histogram(
    "aura_http_request_duration_seconds",
    "HTTP request latency by method and route template.",
    ["method", "route"],
    buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10),
    registry=REGISTRY,
)
JOBS = Counter(
    "aura_jobs_total",
    "Job executions by registered job type and outcome.",
    ["job_type", "outcome"],
    registry=REGISTRY,
)
ANALYTICS_EVENTS = Counter(
    "aura_analytics_events_total",
    "Analytics collector outcomes by bounded reason (accepted, dnt, bot, quota, ...).",
    ["outcome"],
    registry=REGISTRY,
)
RATE_LIMITED = Counter(
    "aura_rate_limited_total",
    "Requests rejected by rate limiting, by route class and reason.",
    ["route_class", "reason"],
    registry=REGISTRY,
)
