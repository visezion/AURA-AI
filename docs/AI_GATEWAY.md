# AI Gateway specification (ADR-010..013, ADR-017)

Contract version `1.0`; routing policy version `2026.12-v1`. Code: `backend/app/gateway/`. Model output is untrusted data and is never executed as instructions; results carry `output_trust: "untrusted"`.

## Feature contract

| Item | Value |
|---|---|
| Tenant owner | Organization. Provider configs, policy, pins and the ledger carry `tenant_id` (ledger also `workspace_id`) with forced RLS |
| Roles | Provider/policy/pin administration: `ai:manage` (owner, admin). Generation: `workspace:write` (owner, admin, operator) |
| Entitlement | `ai.requests.monthly` (reserved before the call, committed on success, released on failure/block) |
| Consumed resources | Provider capacity (tokens), entitlement units, Valkey keys `aura:ai:circuit:{tenant}:{provider}` |
| Metering | One unit per accepted request; token counts and cost estimate in `ai_requests` |
| Audit | `ai_provider.created/updated/deleted/health_checked`, `ai_policy.updated`, `ai_agent_route.pinned`, `ai.request.succeeded/failed/blocked` in the same transaction as the change |
| Failure handling | Normalized errors, bounded retries, failover, circuit breaker; blocked and failed requests are ledgered |
| Export/deletion | Ledger rows are metadata only (hashes, tokens, explanation) and cascade with the tenant/workspace; provider config deletion keeps ledger rows (no FK) |
| Profiles | Cloud SaaS, self-hosted, private enterprise. Private/loopback provider hosts default to allowed except in `cloud_saas` |

## Request: `GatewayRequest`

`contract_version`, `tenant_id`, `workspace_id`, `agent_key`, `task_class`, `capabilities[]` (`text|streaming|json_output|tools|embeddings`, default `[text]`), `data_classification` (`public|internal|confidential|restricted`, default `internal`), `messages[]` (`role` system/user/assistant, `content`), `max_output_tokens` (1..131072), `temperature` (0..2), `latency_target` (`fast|balanced|relaxed` = 1.5s/5s/20s), `quality_target` (`economy|standard|premium`), `idempotency_key`.

## Result: `GatewayResult`

`request_id`, `idempotent_replay`, `text`, `json_output`, `output_trust`, `provider_config_id`, `connector_type`, `model`, `usage{input_tokens,output_tokens}`, `cost_estimate_usd`, `cost_certain`, `latency_ms`, `outcome` (`succeeded|failed|blocked`), `route` (`RouteExplanation`).

`cost_certain` is true only for local no-cost routes and for pay-as-you-go routes with configured token prices and provider-reported usage. A replay of a finished request returns the ledger evidence with `text = null` (prompt/response text is never stored).

`RouteExplanation`: `policy_version`, `zero_cost_mode`, `data_classification`, `pinned_provider_config_id`, `candidates[]` (`provider_config_id, connector_type, model, eligible, stage, reason, score, score_components`), `selected_*`, `weights`, `failovers[]` (`provider_config_id, model, error_kind, reason, attempts`), `redactions{label:count}`, `idempotency_key`.

## Error taxonomy

`transient` (timeouts, 408/409/425/500/502/504/529, malformed output), `rate_limited` (429; honours Retry-After), `auth` (401/403, credential unresolved), `quota` (402, tenant entitlement), `invalid_request` (400/404/413/422), `unsupported_capability`, `policy_blocked`, `unavailable` (connection refused, 503, open circuit). Only `transient` and `rate_limited` are retried. `invalid_request` and `unsupported_capability` are never failed over. HTTP mapping: policy_blocked 403, quota 429, invalid/unsupported 422, auth/transient 502, rate_limited/unavailable 503. Messages never contain provider bodies or credentials.

## Routing algorithm

For each (provider config, model) candidate, evaluate gates in order and record the first failure:

1. `agent_pin`: if the agent has a pin, only the pinned provider (and model, if set) remains. A pin restricts candidates; it never bypasses a gate.
2. `policy`: classification must be in the tenant policy, the provider config and the connector manifest; `restricted` data requires `locality = local`.
3. `capability`: all required capabilities in the model; `max_output_tokens` within the model limit; `estimated_input + max_output <= context_tokens` (estimate: 1 token per 3 chars + 4 per message).
4. `spend` (only when tenant `zero_cost_mode` is true, the default): admit `local_no_incremental_cost`; admit `prepaid_allowance` only with `allowance_remaining > 0` verified within `AURA_AI_ALLOWANCE_MAX_AGE_SECONDS` (default 1h); `pay_as_you_go` and `unknown` are ineligible. Unknown state fails closed.
5. `health`: circuit `open` is ineligible; `half_open` is allowed as a trial.

Survivors score `w_q*quality + w_l*latency + w_c*cost`, each component in [0,1]:

- quality: success ratio over the last 7 days (minimum 5 samples) else 0.5
- latency: `target/(target+avg_ms)`, 0.5 when unknown
- cost: 1.0 for local no-cost, `1/(1+100*estimated_usd)` when priced, 0 when unpriced

| quality_target | w_q | w_l | w_c |
|---|---|---|---|
| economy | 0.3 | 0.2 | 0.5 |
| standard | 0.5 | 0.3 | 0.2 |
| premium | 0.7 | 0.2 | 0.1 |

Ranking is score descending, then provider id, then model id (deterministic). If no candidate survives, the request is blocked with `policy_blocked`, ledgered, audited and no quota is consumed; the gateway never falls back to an ineligible provider.

## Execution, resilience and privacy

Ranked candidates are tried in order (max `AURA_AI_MAX_FAILOVER_PROVIDERS`, default 3). Per candidate: redaction (remote only), then up to `AURA_AI_MAX_RETRIES` (default 2) retries of transient/rate_limited errors with exponential backoff (0.5s base, 8s cap) plus up to 50% jitter; a Retry-After above the cap triggers immediate failover. The idempotency key is unchanged across failover and every failover reason is stored in `route.failovers`. Circuit breaker per tenant+provider: opens after `AURA_AI_CIRCUIT_FAILURE_THRESHOLD` (5) consecutive failures for `AURA_AI_CIRCUIT_OPEN_SECONDS` (30), then half-open; state lives in Valkey and degrades to process-local memory if Valkey is unavailable (advisory only, never a correctness boundary). Timeouts: connect 5s, read 120s, health probe 5s; redirects are never followed.

Redaction masks private keys, bearer tokens, JWTs, `sk-`/AWS/GitHub/Google/Slack keys and `password|secret|token|api_key = value` assignments for every non-local call; tenant policy `redact_emails` additionally masks emails. Counts only are recorded.

## Credentials and egress safety

`credential_ref` is opaque and only `env:VAR_NAME` is supported (ADR-007), restricted to variables starting with an entry of `AURA_AI_CREDENTIAL_ENV_PREFIXES` (default `AURA_AI_KEY_`), so a tenant administrator cannot aim a provider at platform secrets. The broker resolves the value inside the connector at call time; API responses expose only `credential_configured`. `base_url` is validated (http/https, no userinfo/query/fragment, link-local/metadata addresses always rejected, loopback/private rejected in `cloud_saas` unless `AURA_AI_ALLOW_PRIVATE_PROVIDER_HOSTS`, https required for non-private hosts in production). DNS names are not resolved at validation time (known limitation: DNS rebinding needs an egress proxy/network policy).

## Persistence (migration `20261224_0009`)

`ai_provider_configs` (connector, base_url, credential_ref, billing_mode, locality, allowed_classifications, models, allowance, enabled, version, health), `ai_policy` (one row per tenant; absent row means zero_cost_mode=true, classes public+internal), `ai_agent_routes`, `ai_requests` (hashes, tokens, outcome, route explanation JSON; unique `(tenant_id, idempotency_key)`; no text columns). All have tenant RLS forced; `ai_requests` is insert/update only for the runtime role.

## API (`/api/v1`)

- `GET /tenants/{t}/ai/connectors`
- `POST|GET /tenants/{t}/ai/providers`, `GET|PUT|DELETE /tenants/{t}/ai/providers/{id}` (PUT carries `expected_version`)
- `POST /tenants/{t}/ai/providers/{id}/health` (probes; ollama discovery refreshes the model list)
- `GET|PUT /tenants/{t}/ai-policy` (PUT carries `expected_version`; 0 creates)
- `GET /tenants/{t}/ai/agent-routes`, `PUT /tenants/{t}/ai/agent-routes/{agent_key}`
- `POST /tenants/{t}/workspaces/{w}/ai/generate`

All mutations require `Idempotency-Key` and return 403 `access_denied` (opaque) for missing membership or role.

## Connectors

| Type | Billing | Locality | Notes |
|---|---|---|---|
| `ollama` | local_no_incremental_cost only | local | `/api/tags`, `/api/chat` (stream and non-stream, `format: json`), tokens from `prompt_eval_count`/`eval_count`; discovery assumes a 4096-token context until edited |
| `openai_compatible` | configured, default `unknown` (ineligible in zero-cost mode) | remote by default, configurable | `{base_url}/chat/completions`; usage not guaranteed |
| `anthropic` | pay_as_you_go default | remote | `{base_url}/v1/messages`; model ids and limits come from the provider record; confidential max |
| `fake` | local | local | deterministic; refused when `environment=production` |

Not implemented and not claimed: ChatGPT/Claude subscription OAuth routes, workload identities, AEGIS (blocked). Extension points: a new `AuthMode`, a new connector registered in `build_registry`, and a separate telemetry/revocation path per ADR-013.

## Connector conformance checklist

1. Manifest declares auth modes, supported billing modes with a safe default, locality, data-handling classes, usage reporting, streaming and discovery.
2. No hard-coded host or model id; host from `ProviderTarget.base_url`, models from the provider record or discovery.
3. Explicit connect/read/write/pool timeouts; `follow_redirects=False`.
4. Every failure is mapped to the taxonomy; no provider body, header or credential in messages; Retry-After surfaced as `retry_after`.
5. Usage tokens reported (or `usage_reported=False`); cost never claimed certain without evidence.
6. `generate`, `stream` (final chunk carries usage), `health` and `discover_models` implemented; health never raises.
7. Credentials resolved only through `CredentialBroker` inside the call; never logged.
8. Tests with `httpx.MockTransport` for success, each error class, streaming and malformed responses.
