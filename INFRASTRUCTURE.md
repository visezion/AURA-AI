# Infrastructure Architecture

Status: Target profiles; only the basic Compose foundation exists  
Last updated: 2026-12-22

## Deployment profiles

| Profile | Isolation | Intended use |
|---|---|---|
| Cloud SaaS | Shared control plane with strict tenant isolation | Commercial multi-customer service |
| Self-hosted | Customer-operated single or multi-organization instance | Data ownership and local operation |
| Private enterprise | Dedicated application/data infrastructure | Contractual isolation and custom controls |

The same application artifacts support all profiles. Configuration and server-evaluated feature flags select registration, billing, platform administration, domain and integration capabilities. Security-critical controls cannot be disabled by a frontend flag.

## Initial topology

Reverse proxy/ingress -> stateless React delivery and FastAPI instances -> private PostgreSQL/pgvector, Valkey, object storage and worker networks. Worker pools are separated by AI, research, content, publishing, media, analytics, notifications and billing queues. Prometheus/OpenTelemetry collection and centralized logs remain internal.

PostgreSQL, Valkey, object storage administration, worker control and monitoring administration are never public. Development may bind selected services to localhost only. Production uses TLS, restricted egress, request/body limits, rate limits and managed DNS. Optional tenant/custom domains require ownership verification and certificate lifecycle controls.

## Scaling path

1. Single-host Compose with persistent external volumes and tested backups.
2. Multiple stateless API/front-end instances and independently scaled workers.
3. Connection pooling, database replicas, dedicated media/AI nodes and external S3-compatible storage.
4. High availability and Kubernetes only after measured operational need and staffing justify it.

Container images must be immutable, scanned and promoted between environments. Production configuration, secrets and data never flow back into development.

