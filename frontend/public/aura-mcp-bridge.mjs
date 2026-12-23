#!/usr/bin/env node
// AURA MCP stdio bridge.
//
// Lets an MCP client that speaks stdio (Claude Code, Claude Desktop, Codex, OpenClaw) use AURA's
// Streamable HTTP endpoint when the client cannot trust a self-hosted certificate itself.
// It trusts ONLY the AURA certificate authority given in AURA_CA_FILE (or the system roots when
// unset), never disables verification, and never logs the token.
//
// Environment:
//   AURA_MCP_URL    https://<host>/mcp                      (required)
//   AURA_MCP_TOKEN  aura_pat_...                            (required)
//   AURA_CA_FILE    path to aura-root-ca.crt                (optional; self-hosted LAN installs)
//
// Example (Claude Code):
//   claude mcp add -s user aura -e AURA_MCP_URL=https://host/mcp -e AURA_MCP_TOKEN=aura_pat_... \
//     -e AURA_CA_FILE=/path/aura-root-ca.crt -- node /path/aura-mcp-bridge.mjs
// Requires Node.js 18 or newer. No dependencies.

import fs from "node:fs";
import https from "node:https";
import readline from "node:readline";

const url = new URL(process.env.AURA_MCP_URL ?? "");
const token = process.env.AURA_MCP_TOKEN ?? "";
if (url.protocol !== "https:" || !token.startsWith("aura_pat_")) {
  process.stderr.write("aura-mcp-bridge: set AURA_MCP_URL (https://.../mcp) and AURA_MCP_TOKEN (aura_pat_...)\n");
  process.exit(2);
}
const ca = process.env.AURA_CA_FILE ? fs.readFileSync(process.env.AURA_CA_FILE) : undefined;
const agent = new https.Agent({ keepAlive: true, ca });

let sessionId = null;
let protocolVersion = null;

function post(body) {
  const payload = Buffer.from(body, "utf8");
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
    "Content-Length": payload.length,
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  if (protocolVersion) headers["MCP-Protocol-Version"] = protocolVersion;
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: "POST", agent, headers, timeout: 120_000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const sid = res.headers["mcp-session-id"];
        if (typeof sid === "string" && sid) sessionId = sid;
        resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    req.end(payload);
  });
}

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function fail(id, message) {
  if (id !== undefined && id !== null) write({ jsonrpc: "2.0", id, error: { code: -32000, message } });
  process.stderr.write(`aura-mcp-bridge: ${message}\n`);
}

async function handle(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return; // not JSON-RPC; ignore
  }
  const id = Array.isArray(message) ? undefined : message.id;
  try {
    const { status, text } = await post(line);
    if (status === 202 || !text) return;
    if (status === 401) return fail(id, "AURA rejected the access token (revoked, expired or wrong). Create a new one in Settings > Connections.");
    if (status >= 400) return fail(id, `AURA returned HTTP ${status}`);
    const reply = JSON.parse(text);
    if (!Array.isArray(reply) && message.method === "initialize" && reply.result?.protocolVersion) {
      protocolVersion = reply.result.protocolVersion;
    }
    write(reply);
  } catch (error) {
    fail(id, `cannot reach AURA at ${url.origin}: ${error.code ?? error.message}`);
  }
}

let pending = 0;
let closed = false;
const finish = () => { if (closed && pending === 0) agent.destroy(); };
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  pending += 1;
  void handle(line).finally(() => { pending -= 1; finish(); });
});
rl.on("close", () => { closed = true; finish(); });
