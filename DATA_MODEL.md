# Data Model

Status: Tenancy, identity/RBAC, entitlement and product-registration kernels verified
Last updated: 2026-12-23

## Identity and tenancy

| Aggregate | Purpose | Ownership |
|---|---|---|
| PlatformUser | Application identity mapped to one or more external IdP subjects | Platform |
| Organization | Tenant, customer and billing boundary | Platform registry |
| Workspace | Operational subdivision | Tenant |
| Membership | User-to-organization relationship, status and role grants | Tenant |
| Role / Permission / RoleGrant | Configurable authorization model | Platform definitions plus tenant custom roles |
| Invitation | Expiring organization invitation | Tenant |
| SessionDevice | Application session/device metadata and revocation state | User and tenant context |

## Commercial control plane

| Aggregate | Purpose | Ownership |
|---|---|---|
| Plan / PlanVersion | Versioned commercial plan definition | Platform |
| EntitlementDefinition | Feature or resource limit schema | Platform |
| PlanEntitlement | Value assigned by plan version | Platform |
| Subscription | Tenant plan, lifecycle, trial and grace state | Tenant |
| SubscriptionOverride | Audited tenant-specific entitlement override | Tenant |
| UsageEvent / UsageRollup | Immutable metering input and derived period total | Tenant |
| BillingAccount / InvoiceReference / PaymentEvent | Provider-neutral commercial records, never card data | Tenant |

## Marketing data plane

Workspace-owned aggregates include products, brands, audiences, knowledge sources/revisions/chunks, agent profiles, strategies, campaigns, content assets/claims, integrations/credential references, workflows/runs/steps, publications, consent/suppression, leads, metric observations, notifications and audit events.

Every tenant-owned table has `tenant_id`; workspace-owned tables also have `workspace_id`. Primary and foreign-key designs prevent a workspace or child record from referring to another tenant. Soft deletion never replaces legally required erasure workflows.

## Common columns and invariants

- UUID identifiers generated independently of tenant sequence.
- `tenant_id` and optional `workspace_id` are immutable after creation.
- UTC `created_at`/`updated_at`, actor metadata and optimistic version where mutable.
- Idempotency keys are unique within tenant plus operation scope.
- Money stores ISO currency and integer minor units; never floating point.
- Usage events carry source, quantity, unit, period, correlation and deduplication key.
- Provider payloads are minimized; raw webhook bodies have encrypted/retained handling rules.
- Vector rows repeat tenant/workspace/source identifiers and preserve provenance.

Revisions `20261222_0001` through `20261222_0004` implement platform users, organizations, workspaces, memberships, baseline roles, plans/versions, entitlement definitions/values/overrides, subscriptions, quota reservations and usage events. Revision `20261223_0005` adds workspace-owned products and append-only audit events. Revision `20261223_0006` adds restricted workspace discovery for a verified identity; its live PostgreSQL test awaits CI. Revisions through `0005` are live-verified.

