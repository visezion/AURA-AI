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
export const CODEX_CA_ENV = (file = CA_FILE) => `SSL_CERT_FILE=${file}`;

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
