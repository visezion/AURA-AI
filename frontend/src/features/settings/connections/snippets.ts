import type { AccessToken, TokenRole, TokenScope } from "../accessTokensApi";

export type Client = "claude-code" | "claude-desktop" | "codex";

export const CLIENT_LABEL: Record<Client, string> = { "claude-code": "Claude Code", "claude-desktop": "Claude Desktop", codex: "ChatGPT (Codex)" };

/** Sensible defaults: read, research, draft and plan. Approving and publishing stay with a human. */
export const CONNECT_SCOPES: TokenScope[] = ["workspace:read", "knowledge:read", "knowledge:write", "research:run", "content:write", "campaigns:write"];
export const READ_ONLY_SCOPES: TokenScope[] = ["workspace:read", "knowledge:read"];
export const CONNECT_EXPIRY_DAYS = 90;

/** A viewer cannot hold write scopes; everyone else gets an operator token (never above their own role). */
export function tokenPlan(membershipRole: string): { role: TokenRole; scopes: TokenScope[] } {
  return membershipRole === "viewer" ? { role: "viewer", scopes: READ_ONLY_SCOPES } : { role: "operator", scopes: CONNECT_SCOPES };
}

export function tokenName(client: Client, now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  return `${CLIENT_LABEL[client]} on ${day}`.slice(0, 80);
}

export function mcpUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/mcp`;
}

export function claudeCodeSnippet(url: string, token: string): string {
  return `claude mcp add --transport http aura ${url} --header "Authorization: Bearer ${token}"`;
}

export function claudeDesktopSnippet(url: string, token: string): string {
  return JSON.stringify(
    { mcpServers: { aura: { command: "npx", args: ["-y", "mcp-remote", url, "--header", "Authorization:${AURA_AUTH}"], env: { AURA_AUTH: `Bearer ${token}` } } } },
    null,
    2,
  );
}

export function codexConfigSnippet(url: string): string {
  return `[mcp_servers.aura]\nurl = "${url}"\nbearer_token_env_var = "AURA_MCP_TOKEN"`;
}

export function codexEnvSnippets(token: string): { windows: string; unix: string } {
  return { windows: `setx AURA_MCP_TOKEN "${token}"`, unix: `export AURA_MCP_TOKEN="${token}"` };
}

export const CA_FILE = "aura-root-ca.crt";
export function caUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/${CA_FILE}`;
}

export const TRUST_COMMANDS = {
  windows: `certutil -addstore -f "ROOT" ${CA_FILE}`,
  macos: `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ${CA_FILE}`,
  linux: `sudo cp ${CA_FILE} /usr/local/share/ca-certificates/ && sudo update-ca-certificates`,
};
export const NODE_CA_ENV = (file = CA_FILE) => `NODE_EXTRA_CA_CERTS=${file}`;

/* ------------------------------------------------------------- self-hosted bridge setup */
// Self-hosted LAN installs use a private certificate authority that desktop AI apps do not trust
// (and Claude Code ignores NODE_EXTRA_CA_CERTS for MCP). The bridge (served at /aura-mcp-bridge.mjs,
// runs on Node.js) trusts only this server's CA, so one paste sets everything up.

export const BRIDGE_FILE = "aura-mcp-bridge.mjs";

/** True for private-network hosts (IP ranges, localhost, .local/.lan/.internal names). */
export function isSelfHostedOrigin(origin: string): boolean {
  let host: string;
  try { host = new URL(origin).hostname.toLowerCase(); } catch { return false; }
  if (host === "localhost" || /\.(local|lan|internal|home\.arpa)$/.test(host)) return true;
  const m = host.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return host.startsWith("[fd") || host.startsWith("[fc");
}

const BS = "\\";
const trimBase = (origin: string) => origin.replace(/\/+$/, "");

/** PowerShell: download the CA (first use) and then the bridge, verified with that CA. */
function winDownload(origin: string): string[] {
  const o = trimBase(origin);
  return [
    `$d = "$HOME${BS}.aura"; New-Item -ItemType Directory -Force $d | Out-Null`,
    `curl.exe -fsSk "${o}/${CA_FILE}" -o "$d${BS}${CA_FILE}"`,
    `curl.exe -fsS --ssl-no-revoke --cacert "$d${BS}${CA_FILE}" "${o}/${BRIDGE_FILE}" -o "$d${BS}${BRIDGE_FILE}"`,
  ];
}
function unixDownload(origin: string): string[] {
  const o = trimBase(origin);
  return [
    "mkdir -p ~/.aura",
    `curl -fsSk "${o}/${CA_FILE}" -o ~/.aura/${CA_FILE}`,
    `curl -fsS --cacert ~/.aura/${CA_FILE} "${o}/${BRIDGE_FILE}" -o ~/.aura/${BRIDGE_FILE}`,
  ];
}
const WIN_HOME_FWD = `$h = $HOME -replace '${BS}${BS}','/'`;

export type OS = "windows" | "unix";

export function claudeCodeBridgeSnippet(origin: string, token: string, os: OS): string {
  const url = mcpUrl(origin);
  if (os === "windows") {
    return [
      ...winDownload(origin),
      // Remove and add share one line so a half-run paste can never leave Claude Code without an entry.
      `claude mcp remove aura -s user 2>$null; claude mcp remove aura -s local 2>$null; claude mcp add -s user aura -e AURA_MCP_URL=${url} -e AURA_MCP_TOKEN=${token} -e "AURA_CA_FILE=$d${BS}${CA_FILE}" -- node "$d${BS}${BRIDGE_FILE}"`,
      "claude mcp list | Select-String aura",
    ].join("\n");
  }
  return [
    ...unixDownload(origin),
    `claude mcp remove aura -s user 2>/dev/null; claude mcp remove aura -s local 2>/dev/null; claude mcp add -s user aura -e AURA_MCP_URL=${url} -e AURA_MCP_TOKEN=${token} -e AURA_CA_FILE="$HOME/.aura/${CA_FILE}" -- node "$HOME/.aura/${BRIDGE_FILE}"`,
    "claude mcp list | grep aura",
  ].join("\n");
}

export function codexBridgeSnippet(origin: string, token: string, os: OS): string {
  const url = mcpUrl(origin);
  if (os === "windows") {
    const q = '`"';
    const toml = `${"`n"}[mcp_servers.aura]${"`n"}command = ${q}node${q}${"`n"}args = [${q}$h/.aura/${BRIDGE_FILE}${q}]${"`n"}env = { AURA_MCP_URL = ${q}${url}${q}, AURA_MCP_TOKEN = ${q}${token}${q}, AURA_CA_FILE = ${q}$h/.aura/${CA_FILE}${q} }`;
    return [
      ...winDownload(origin),
      `${WIN_HOME_FWD}; New-Item -ItemType Directory -Force "$HOME${BS}.codex" | Out-Null`,
      `Add-Content "$HOME${BS}.codex${BS}config.toml" "${toml}"`,
    ].join("\n");
  }
  return [
    ...unixDownload(origin),
    "mkdir -p ~/.codex && cat >> ~/.codex/config.toml <<EOF",
    "",
    "[mcp_servers.aura]",
    'command = "node"',
    `args = ["$HOME/.aura/${BRIDGE_FILE}"]`,
    `env = { AURA_MCP_URL = "${url}", AURA_MCP_TOKEN = "${token}", AURA_CA_FILE = "$HOME/.aura/${CA_FILE}" }`,
    "EOF",
  ].join("\n");
}

export function claudeDesktopBridgeSnippet(origin: string, token: string, os: OS): string {
  const url = mcpUrl(origin);
  if (os === "windows") {
    return [
      ...winDownload(origin),
      `${WIN_HOME_FWD}; $p = "$env:APPDATA${BS}Claude${BS}claude_desktop_config.json"; New-Item -ItemType Directory -Force (Split-Path $p) | Out-Null`,
      "$c = if (Test-Path $p) { Get-Content $p -Raw | ConvertFrom-Json } else { [pscustomobject]@{} }",
      "if (-not $c.mcpServers) { $c | Add-Member -Force mcpServers ([pscustomobject]@{}) }",
      `$c.mcpServers | Add-Member -Force aura ([pscustomobject]@{ command = "node"; args = @("$h/.aura/${BRIDGE_FILE}"); env = [pscustomobject]@{ AURA_MCP_URL = "${url}"; AURA_MCP_TOKEN = "${token}"; AURA_CA_FILE = "$h/.aura/${CA_FILE}" } })`,
      "[IO.File]::WriteAllText($p, ($c | ConvertTo-Json -Depth 10))",
    ].join("\n");
  }
  const json = JSON.stringify({ mcpServers: { aura: { command: "node", args: [`/Users/YOU/.aura/${BRIDGE_FILE}`], env: { AURA_MCP_URL: url, AURA_MCP_TOKEN: token, AURA_CA_FILE: `/Users/YOU/.aura/${CA_FILE}` } } } }, null, 2);
  return [...unixDownload(origin), "# Then put this in ~/Library/Application Support/Claude/claude_desktop_config.json (replace YOU):", json].join("\n");
}

/* ------------------------------------------------------------- connection status */

/** Readable name for the MCP client's self-reported clientInfo.name (informational only). */
export function friendlyClient(name: string | null | undefined): string | null {
  if (!name) return null;
  const n = name.toLowerCase();
  if (n.includes("claude-code") || n === "claude code") return "Claude Code";
  if (n.includes("claude-ai") || n.includes("claude desktop") || n === "claude") return "Claude Desktop";
  if (n.includes("mcp-remote")) return "Claude Desktop (mcp-remote)";
  if (n.includes("codex")) return "Codex (ChatGPT)";
  if (n.includes("openclaw")) return "OpenClaw";
  if (n === "unknown client") return "an MCP client";
  return name;
}

export function timeAgo(iso: string, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export const ONLINE_MINUTES = 15;
export type ConnectionState = { state: "connected" | "idle" | "waiting" | "disconnected" | "expired"; tone: "success" | "info" | "warning" | "neutral"; label: string; detail: string };

/** Turns token usage into a plain status: has the external AI actually connected, and when was it last seen? */
export function connectionState(token: AccessToken, now: number = Date.now()): ConnectionState {
  const client = friendlyClient(token.last_client_name);
  const version = token.last_client_version ? ` ${token.last_client_version}` : "";
  const seenAt = [token.last_client_at, token.last_used_at].filter((v): v is string => !!v).sort().pop() ?? null;
  if (token.status === "revoked") return { state: "disconnected", tone: "neutral", label: "Disconnected", detail: "Token revoked. Connect again to create a new one." };
  if (token.status === "expired") return { state: "expired", tone: "warning", label: "Expired", detail: "Token expired. Connect again to create a new one." };
  if (!seenAt) return { state: "waiting", tone: "warning", label: "Not connected yet", detail: "Run the setup command, then open the app. This updates by itself." };
  const who = client ? `${client}${version}` : "An MCP client";
  const recent = now - new Date(seenAt).getTime() < ONLINE_MINUTES * 60_000;
  return recent
    ? { state: "connected", tone: "success", label: "Connected", detail: `${who}, last seen ${timeAgo(seenAt, now)}` }
    : { state: "idle", tone: "info", label: "Set up, idle", detail: `${who}, last seen ${timeAgo(seenAt, now)}. It reconnects when you next use it.` };
}

/** Tokens created from this page (by name) or that an MCP client has used. */
export function isConnectionToken(token: AccessToken): boolean {
  return Object.values(CLIENT_LABEL).some((label) => token.name.startsWith(label)) || !!token.last_client_name;
}

/** This user's earlier tokens of the same kind that no app ever used; retired when a new connection is created. */
export function staleConnectionTokens(tokens: AccessToken[], client: Client, keepId: string): AccessToken[] {
  const prefix = `${CLIENT_LABEL[client]} on `;
  return tokens.filter((t) => t.id !== keepId && t.created_by_me && t.status === "active" && t.name.startsWith(prefix) && !t.last_used_at && !t.last_client_at);
}
