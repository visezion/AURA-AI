import type { TokenRole, TokenScope } from "../accessTokensApi";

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
