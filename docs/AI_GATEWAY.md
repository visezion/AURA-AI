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

`credential_ref` is opaque and has two schemes. `secret:<uuid>` (preferred, console flow) points at a tenant-owned key stored in `encrypted_secrets` (see "Stored provider keys"). `env:VAR_NAME` (self-hosted operators) is supported (ADR-007), restricted to variables starting with an entry of `AURA_AI_CREDENTIAL_ENV_PREFIXES` (default `AURA_AI_KEY_`), so a tenant administrator cannot aim a provider at platform secrets. The broker resolves the value inside the connector at call time; API responses expose only `credential_configured`. `base_url` is validated (http/https, no userinfo/query/fragment, link-local/metadata addresses always rejected, loopback/private rejected in `cloud_saas` unless `AURA_AI_ALLOW_PRIVATE_PROVIDER_HOSTS`, https required for non-private hosts in production). DNS names are not resolved at validation time (known limitation: DNS rebinding needs an egress proxy/network policy).

## Stored provider keys (`secret:` references)

The console sends the raw API key once, in a write-only `api_key` field on provider create, the key-rotation endpoint, or the pre-save probe. The service seals it with the existing envelope store (AES-256-GCM data key wrapped by the active master key; AAD = tenant id + secret id + purpose `ai_provider_api_key`) inside the same tenant transaction as the provider row, and stores `credential_ref = secret:<id>`. The key is never returned, logged, audited or put in an error: views expose `credential_configured` and `credential_kind` (`none|env|secret`) only; the global 422 handler omits rejected input; sizes are validated in the service so an error cannot echo the key.

- A client can never supply a `secret:` reference (it could name another secret); `PUT` keeps the existing one. `api_key` together with an `env:` reference is rejected.
- Resolution (`service.resolve_credentials`) happens just before a call, for the providers that may actually be tried, in a tenant-scoped transaction: RLS and `tenant_id` filter the read and the tenant id is part of the AAD, so a reference copied to another organization never resolves. The plaintext lives in a `ContextVar` scope (`credentials.credential_scope`) for that one gateway call; `CredentialBroker.resolve` reads only from that scope and the connector asks it for the key per request. Unreadable keys (master key removed, tampering) fail closed as `auth/credential_unavailable` with no network call.
- Rotation: `POST .../providers/{id}/rotate-key` re-seals in place (same secret id, `rotated_at` set, audited `ai_provider.key_rotated`). Master-key rotation uses `python -m app.cli rotate-secrets` (DEK re-wrap only) and keeps stored provider keys working.
- Deleting a provider deletes its secret in the same transaction. Secrets are bound to the workspace of the admin who stored them; deleting that workspace deletes the key (re-enter it).
- Workers that run agents need `AURA_SECRETS_MASTER_KEYS` too (same as publishing/email), otherwise stored keys are `credential_unavailable`.
- `env:` references keep the SaaS confinement rule (`AURA_AI_KEY_T<TENANT_HEX>_` prefix in `cloud_saas`).

## Provider catalog and presets

`GET /tenants/{t}/ai/catalog` serves `app/gateway/catalog.py` (versioned static data, `CATALOG_VERSION`). A preset carries connector type, default base URL (or a template with URL parameters, e.g. the Azure resource name), auth style, key hint, default billing mode and locality, allow-listed connector `settings`, suggested models with context/output limits and capabilities, discovery support, a docs link, `verified` and notes. Local presets are marked `available=false` where private hosts are disabled (`cloud_saas`). Presets are only form defaults: the stored provider record and the router never trust them.

| Preset | Connector | Auth | Notes / verification |
|---|---|---|---|
| Anthropic Claude | `anthropic` | `x-api-key` + `anthropic-version` | Messages API; discovery via `GET /v1/models` (ids only; limits from the preset). Verified against documentation. |
| OpenAI | `openai_compatible` | Bearer | `max_completion_tokens`; temperature omitted for `o1/o3/o4/gpt-5` prefixes; embeddings supported. |
| Google Gemini | `openai_compatible` | Bearer | `https://generativelanguage.googleapis.com/v1beta/openai`; `models/` id prefix stripped on discovery. |
| Mistral, Groq, DeepSeek, Together, Fireworks, OpenRouter | `openai_compatible` | Bearer | OpenRouter and Together discovery also return context length and prices. |
| xAI Grok | `openai_compatible` | Bearer | `verified: false`: model limits unconfirmed. |
| Perplexity | `openai_compatible` | Bearer | `verified: false`; no `/models`, so Test connection sends a one-token chat (`health_mode=chat_probe`); JSON mode not advertised. |
| Azure OpenAI | `openai_compatible` | `api-key` header | `verified: false` (documented api-version `2024-10-21`, not exercised on a live resource). `url_style=azure_deployments`: `{base}/deployments/{model}/chat/completions?api-version=...`; the deployment name is the model id; no discovery. |
| Ollama | `ollama` | none | local, `local_no_incremental_cost`; discovery `/api/tags`. |
| LM Studio, vLLM | `openai_compatible` | none / optional bearer | `verified: false`; local; models usually entered or discovered. |
| Any OpenAI-compatible URL | `openai_compatible` | optional bearer | billing defaults to `unknown` (blocked in zero-cost mode); locality selectable. |

Connector settings (`ai_provider_configs.settings`, allow-listed in `catalog.ALLOWED_SETTINGS`): `auth_style` (`bearer|api-key|none`), `url_style` (`standard|azure_deployments`), `api_version`, `max_tokens_param`, `no_temperature_prefixes`, `health_mode` (`models|chat_probe`), `probe_model`, `anthropic_version`.

Model discovery: `POST .../providers/probe` (before saving; body = provider config incl. `api_key`; nothing is persisted, audited as `ai_provider.probed`) and `POST .../providers/{id}/discover-models` (saved provider, audited `ai_provider.models_discovered`) return health plus discovered models. Non-chat ids (speech, image, moderation) are skipped; limits come from the catalog (exact/prefix match), the provider if it publishes them, else a conservative 8192-token default flagged `limits_known=false`. Discovery is advisory: the admin picks models and saves them with `PUT`. Probe calls use the same SSRF-guarded client (connect-time pinning), no redirects, short timeouts, no retries.

## Brains: per-agent assignment

`GET /tenants/{t}/ai/agents` lists every agent that calls AI (profiles `content.writer`, `marketing.director`, `content.reviewer` (QA), `research.market|audience|competitor|seo`, and `knowledge-embeddings`) with its required capabilities and current assignment. `PUT /tenants/{t}/ai/agent-routes/{agent_key}` sets a primary `provider_config_id` (+ optional `model`) and up to 3 ordered `fallbacks`, versioned (`expected_version`, 0 for new), audited (`ai_agent_route.pinned`), idempotent; `DELETE` returns the agent to automatic routing (`ai_agent_route.cleared`). Providers and models are validated against the tenant's own providers.

Routing with an assignment: candidates outside the assignment are dropped (`not_pinned`); every remaining candidate still passes the policy, capability, spend and health gates, and the survivors are ordered primary, then fallbacks in the listed order (score only orders the models of one assigned provider). If everything assigned is blocked the request is refused with `policy_blocked` and the per-candidate reasons in `route.candidates`; it never silently falls back to unassigned providers. The executor attempts at most `AURA_AI_MAX_FAILOVER_PROVIDERS` (default 3) candidates. Deleting a primary provider cascades the assignment away (automatic routing).

## Cost policy: zero-cost mode and spend cap

`ai_policy.zero_cost_mode` defaults to on. Turning it off (`PUT /ai-policy` with `zero_cost_mode=false`) needs `acknowledge_paid_providers=true` and either `monthly_spend_cap_usd` or `allow_uncapped_spend=true`; it is audited as `ai_policy.zero_cost_disabled` (`ai_policy.zero_cost_enabled` when switched back; plain edits `ai_policy.updated`). With the mode off and a cap set, non-local candidates are gated (`spend` stage): `spend_cap_billing_unknown` (billing `unknown` fails closed), `monthly_spend_cap_reached` (estimated spend of succeeded requests this UTC month >= cap), `spend_cap_model_price_unknown` (pay-as-you-go model without prices), `monthly_spend_cap_would_be_exceeded` (month spend + worst case for this request). Limitations: spend is estimated from configured prices and reported tokens (provider invoice is authoritative), embeddings are not ledgered, and concurrent requests may overshoot slightly.

## Persistence (migrations `20261224_0009`, `20261228_0020`)

`ai_provider_configs` (connector, base_url, credential_ref, `settings`, `preset_key`, billing_mode, locality, allowed_classifications, models, allowance, enabled, version, health), `ai_policy` (one row per tenant; `monthly_spend_cap_usd`; absent row means zero_cost_mode=true, classes public+internal), `ai_agent_routes` (primary + `fallbacks`), `ai_requests` (hashes, tokens, outcome, route explanation JSON; unique `(tenant_id, idempotency_key)`; no text columns). All have tenant RLS forced; `ai_requests` is insert/update only for the runtime role.

## API (`/api/v1`)

- `GET /tenants/{t}/ai/connectors`, `GET /tenants/{t}/ai/catalog`
- `POST /tenants/{t}/ai/providers/probe`, `POST /tenants/{t}/ai/providers/{id}/rotate-key`, `POST /tenants/{t}/ai/providers/{id}/discover-models`
- `GET /tenants/{t}/ai/agents`, `DELETE /tenants/{t}/ai/agent-routes/{agent_key}`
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
| `openai_compatible` | configured, default `unknown` (ineligible in zero-cost mode) | remote by default, configurable | `{base_url}/chat/completions` (Azure: deployments URL + `api-version`); auth bearer / `api-key` / none; `/models` discovery; usage not guaranteed |
| `anthropic` | pay_as_you_go default | remote | `{base_url}/v1/messages`; `/v1/models` discovery (ids only); limits come from the provider record; confidential max |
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
