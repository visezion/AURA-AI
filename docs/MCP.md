# AURA MCP server and access tokens

AURA exposes its marketing tools to AI agents that **you run yourself** (Claude Code, Claude Desktop, OpenAI Codex CLI, OpenClaw, any MCP client) through the Model Context Protocol. The agent is the brain; AURA is the toolbox and the system of record.

**Credentials.** Those clients sign in to their own providers with their own official authentication (Claude / ChatGPT / API key). AURA never asks for, receives or stores any of those credentials. The only secret AURA issues is an AURA access token that lets the client call AURA's tools.

## Security model

| Property | Behaviour |
|---|---|
| Owner | A signed-in user creates a token in **Settings > Access tokens** for ONE workspace of ONE organization (tenant). |
| Identity | The token acts as its creator. Authorization uses the creator's **current** membership: if they are removed, suspended or demoted the token loses (or lowers) access immediately. |
| Role cap | `viewer`, `operator` or `admin`, never above the creator's own role. Owner tokens cannot be issued. Effective role = lower of token role and current role. |
| Scopes | `workspace:read`, `knowledge:read`, `knowledge:write`, `research:run`, `content:write`, `campaigns:write`, `content:approve`, `publish:schedule`. Viewer tokens may only hold read scopes. Default for a new token: read, draft, research (no approve, no publish). |
| Expiry | Mandatory: 1 to 365 days, default 30. Maximum 25 active tokens per user per workspace. |
| Storage | Shown once. AURA stores only an HMAC-SHA256 digest keyed by a sub-key derived (HKDF) from the secret-store master key (`AURA_SECRETS_MASTER_KEYS`); verification is constant time. Retiring the master key a token was issued under invalidates it. |
| Format | `aura_pat_<32 hex id>_<43 char secret>`; the fixed prefix lets secret scanners find leaked tokens. |
| Reach | Default deny. A token can only call the allow-listed workspace routes used by the tools below, only for its own tenant/workspace. Platform administration, members, billing, AI provider keys, emergency stop, channel connection and token management are never reachable with a token. |
| Policy | Disabled tenant/workspace, emergency stop, entitlements, quotas, QA checks, approval and self-approval policy, publishing policy and rate limits apply exactly as for the console. Approving needs `content:approve`, publishing needs `publish:schedule`, and both still go through the normal rules. |
| Rate limit | Per token (read/write classes), in addition to the per-IP limit. |
| Audit | Create, revoke and denied uses (`access_token.denied.scope|route|revoked|expired|user_inactive`) are audited. Every audit event written during a token request records `actor = creating user` and `via_token_id`. `last_used_at` / IP are tracked (writes throttled to once a minute). |
| Untrusted data | Knowledge, research findings and content text returned by tools are marked as untrusted data. Text an external agent submits is stored as data, attributed to the token's user (so the self-approval policy applies) and marked `provenance = external_agent:<token name>`. |

## Endpoint

`POST https://HOST/mcp` (Streamable HTTP transport, JSON responses, stateless). `Authorization: Bearer aura_pat_...` is required. `GET`/`DELETE` return 405 (no server push stream, no server-side sessions). A browser `Origin` that is not an allowed console origin is refused. Supported protocol versions: 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05 (negotiated in `initialize`). Implemented methods: `initialize`, `notifications/*`, `ping`, `tools/list`, `tools/call`. There is no sampling, roots, resources or prompts support.

Caddy routes `/mcp` to the backend in both `infrastructure/caddy/Caddyfile` and `Caddyfile.selfhost`.

### Tools

`tools/list` only returns the tools the token's scopes allow. Tool results are concise JSON text; failures are `isError: true` results with a stable `error` code (for example `token_scope_denied`, `access_denied`, `self_approval_denied`, `invalid_arguments`).

| Tool | Scope needed | What it does |
|---|---|---|
| `list_products`, `get_product_profile` | `workspace:read` | Products and profile |
| `search_knowledge` | `knowledge:read` or `workspace:read` | Semantic knowledge search |
| `add_knowledge_text` | `knowledge:write` | Add text to the knowledge base |
| `run_research` | `research:run` | Start a market / audience / competitor / seo run |
| `get_research_run`, `list_research_findings` | `workspace:read` | Poll and read findings |
| `generate_content` | `content:write` | Start the Content Agent (channel, format, goal, brief, count); returns `run_id` |
| `draft_content_from_agent` | `content:write` | Submit text the external agent wrote as a draft; same QA and approval workflow |
| `get_agent_run`, `list_content`, `get_content` | `workspace:read` | Poll runs, list and read content |
| `update_content_draft`, `submit_content_for_review` | `content:write` | Edit and submit |
| `approve_content` | `content:approve` | Approve (QA and self-approval policy still apply) |
| `list_campaigns`, `get_campaign` | `workspace:read` | Campaigns and plans |
| `create_campaign`, `plan_campaign` | `campaigns:write` | Create a draft campaign; ask the Marketing Director for a strategy |
| `schedule_publication` | `publish:schedule` | Schedule APPROVED content on a connected channel |
| `list_publications`, `list_channels` | `workspace:read` | Publications and channel ids |
| `get_analytics_summary` | `workspace:read` | First-party analytics insights |

Write tools accept an optional `idempotency_key`. Without it, the key is derived from the token, the MCP session id, the JSON-RPC request id, the tool and its arguments, so a retried call replays instead of duplicating.

Typical flow: `list_products` -> `run_research` -> `generate_content` -> poll `get_agent_run` -> `get_content` -> `update_content_draft` -> `submit_content_for_review` (a human approves in the console) -> optionally `schedule_publication`.

## Client setup

Create a token first (Settings > Access tokens), then keep it in an environment variable rather than in shell history:

```sh
export AURA_MCP_TOKEN="aura_pat_..."
```

### Claude Code

```sh
claude mcp add --transport http aura https://HOST/mcp --header "Authorization: Bearer $AURA_MCP_TOKEN"
claude mcp list
```

Add `--scope user` to make it available in every project. Inside Claude Code, `/mcp` shows the connection state.

### Claude Desktop

Claude Desktop's built-in connector UI expects OAuth, which AURA does not provide. Use the `mcp-remote` bridge (requires Node.js) in `claude_desktop_config.json` (Settings > Developer > Edit Config):

```json
{
  "mcpServers": {
    "aura": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://HOST/mcp", "--header", "Authorization:${AURA_AUTH}"],
      "env": { "AURA_AUTH": "Bearer aura_pat_..." }
    }
  }
}
```

Restart Claude Desktop. For a LAN install with a self-signed CA add `"NODE_EXTRA_CA_CERTS": "C:\\path\\aura-caddy-root-ca.crt"` to `env`.

### OpenAI Codex CLI

In `~/.codex/config.toml`:

```toml
[mcp_servers.aura]
url = "https://HOST/mcp"
bearer_token_env_var = "AURA_MCP_TOKEN"
```

Export `AURA_MCP_TOKEN` in the shell that starts `codex`. Older Codex versions may need `experimental_use_rmcp_client = true` for HTTP servers; check `codex mcp --help` for your version.

### OpenClaw and other generic MCP clients

Any client that supports the Streamable HTTP transport and custom headers works. Use:

* URL: `https://HOST/mcp`
* Transport: Streamable HTTP (sometimes called `http` or `streamable-http`)
* Header: `Authorization: Bearer aura_pat_...`

For OpenClaw add an MCP server entry with those three values (see its MCP documentation for the exact config key; the JSON shape is typically `{"url": "...", "transport": "streamable-http", "headers": {"Authorization": "Bearer ..."}}`). Clients that only speak stdio can use `npx -y mcp-remote https://HOST/mcp --header "Authorization:Bearer ..."` as the command.

### LAN installs with a self-signed (Caddy internal CA) certificate

Self-hosted installs use `tls internal`. Copy `aura-caddy-root-ca.crt` (see [DEPLOYMENT.md](../DEPLOYMENT.md), "Trust the Caddy root CA") to the machine running the agent and either import it into the OS trust store, or point the client's runtime at it:

* Node-based clients (Claude Code, Claude Desktop with `mcp-remote`): `NODE_EXTRA_CA_CERTS=/path/to/aura-caddy-root-ca.crt`
* Codex: import the certificate into the operating system trust store. Do not set `SSL_CERT_FILE` to this file alone; that replaces the default bundle and breaks Codex's own connection to OpenAI.

Do not disable certificate verification; the bearer token would then be exposed to anyone on the network.

## Operating notes

* Revoke a token in the console at any time; it stops working on the next request. Revoking or deleting a user's membership also stops its tokens.
* Production requires the secret store (`AURA_SECRETS_MASTER_KEYS`) so tokens survive restarts. In development without it a process-local key is used and tokens are invalid after a restart.
* Keep tokens out of source control. They are prefixed `aura_pat_` so secret scanners can detect them; revoke any leaked token immediately.
* Unverified here: behaviour against the live clients named above (the protocol is covered by automated tests; client-specific configuration keys can change between client versions).


## Self-hosted (private network) installs: the bridge

Desktop AI apps do not trust a self-hosted server's private certificate authority, and Claude Code
ignores `NODE_EXTRA_CA_CERTS` for MCP connections. AURA therefore ships a tiny stdio bridge,
`/aura-mcp-bridge.mjs` (Node.js 18+, no dependencies). The client starts it locally; it forwards
JSON-RPC to `/mcp` with the token and trusts only the CA file given in `AURA_CA_FILE` (verification
is never disabled). Settings > Connections detects private hosts and shows a one-paste setup for
Windows (PowerShell) or macOS/Linux that:

1. downloads `aura-root-ca.crt` (first use) and then the bridge, verified with that CA
   (`curl.exe --ssl-no-revoke` on Windows because a private CA publishes no revocation list);
2. registers AURA in Claude Code (`claude mcp add -s user aura -e ... -- node ~/.aura/aura-mcp-bridge.mjs`),
   Claude Desktop (`claude_desktop_config.json`) or Codex (`~/.codex/config.toml`, stdio server).

The status in Settings > Connections turns to Connected as soon as the client's MCP `initialize`
arrives.
