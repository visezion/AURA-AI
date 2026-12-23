# Agent runtime (AURA-022)

Code: `backend/app/agents/`. Migration `20261225_0012`.

## Feature contract

| Item | Value |
|---|---|
| Tenant owner | Organization; every table carries tenant_id + workspace_id, composite FKs, forced RLS |
| Roles | Run/generate: `workspace:write`; read runs: `workspace:read`. The run executes under the requester's identity (re-authorized by the gateway at call time) |
| Entitlements | `ai.requests.monthly` (gateway, per LLM call), `content.generations.monthly` (one per run, reserved after the tool steps, committed on success, released on failure) |
| Audit | `agent.run.requested`, `agent.run.succeeded|failed|blocked`, `job.enqueued` |
| Failure handling | Deterministic: run status `failed|blocked` with a stable `error_code`; the job never retries (`max_attempts=1`); a redelivered running run is marked `interrupted` |
| Export/deletion | `agent_runs`/`agent_steps` hold ids, hashes, counts and redacted scalar metadata (no prompts or output); they cascade with the workspace/tenant |
| Profiles | All deployment profiles |

## Runtime

- `AgentProfile` (key, version, purpose, allowed tools, task_class, capabilities, data_classification, max tokens, step timeout, max steps) registered in `profiles.py`; `content.writer` v1 and `content.reviewer` v1 (no tools, advisory).
- Job type `agent.run` (capability `ai`). Each step is numbered, bounded by `max_steps`, preceded by an emergency-stop check for `ai` (unknown state = stopped, run `blocked/emergency_stop`), wrapped in a timeout and recorded in `agent_steps` (`kind` tool|llm|validate|persist, redacted scalar metadata only).
- Tools are default-deny: usable only if in the profile's `allowed_tools` and the run's grants; a refused call is recorded as `blocked`. Tools: `product.profile`, `knowledge.retrieve` (lazy import of `app.knowledge.retrieval.retrieve(session, tenant_id, workspace_id, product_id, query, limit)`; if missing or failing the agent gets no evidence and claims become unsupported). The retrieve function is called on a fresh session outside a transaction and is expected to open its own tenant transaction.
- Model output and retrieved text are untrusted data: evidence, brief and profile are delimited with a per-run nonce and the system prompt forbids following embedded instructions.
- Run error codes: `emergency_stop`, `step_limit_exceeded`, `step_timeout`, `tool_not_granted`, `invalid_model_output`, entitlement codes, `gateway_<kind>`, `access_denied`, `unknown_agent`, `interrupted`, `internal_error`.
- `AURA_CONTENT_LLM_REVIEW_ENABLED` (default false) enables the advisory reviewer step.
