# Operations

Status: Production requirements; implementation pending  
Last updated: 2026-12-22

## Service objectives

Initial objectives are planning targets until load and recovery tests establish baselines: API availability target 99.5% monthly excluding announced maintenance, p95 internal control-API latency below 500 ms at the documented minimum load, and critical health detection within 60 seconds.

## Observability

Use structured logs, OpenTelemetry traces/metrics, Prometheus and Grafana. Monitor API latency/errors, authentication anomalies, tenant resource consumption, database pools/locks, queue depth/age, worker failures, provider health, publishing failures, object storage, billing webhooks, backup age and certificate expiry.

Tenant dashboards expose only that tenant's operational data. Platform dashboards use controlled aggregate or tenant-tagged data. Logs must not contain credentials, raw tokens, sensitive prompts or unnecessary personal data.

## Operational controls

- Per-tenant and global emergency stops.
- Maintenance mode and read-only mode with audited activation.
- Dead-letter inspection and tenant-scoped replay/cancellation.
- Runbooks for authentication, database, queue, object storage, provider, publishing and billing incidents.
- Severity definitions, escalation contacts, status communication and post-incident review.
- Time-bounded, justified and audited support elevation.

No production deployment is approved until owners, alert routes, runbooks and rollback criteria are assigned.

