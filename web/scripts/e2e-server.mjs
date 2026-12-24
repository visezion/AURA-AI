#!/usr/bin/env node
/**
 * Starts an isolated AURA dev server for the Playwright suite.
 *
 * `next dev` locks the project's .next directory, so a second server cannot run next to your
 * normal dev server (port 3000). This script copies the app into a throwaway sibling folder
 * (node_modules is linked, not copied), gives it its own PGlite data directory and starts it on
 * E2E_PORT (default 3100). Your .next, .data and dev server are never touched.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = path.resolve(process.env.E2E_RUN_DIR ?? path.join(web, "..", ".aura-e2e-run"));
const port = process.env.E2E_PORT ?? "3100";
const app = path.join(run, "web");

fs.rmSync(run, { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });
for (const item of ["src", "public", "drizzle", "package.json", "tsconfig.json", "next.config.ts", "postcss.config.mjs"]) {
  const from = path.join(web, item);
  if (fs.existsSync(from)) fs.cpSync(from, path.join(app, item), { recursive: true });
}
fs.symlinkSync(path.join(web, "node_modules"), path.join(app, "node_modules"), "junction");
// Let Turbopack follow the linked node_modules, which live outside the copied folder.
const rootDir = path.resolve(web, "..").split(path.sep).join("/");
fs.appendFileSync(
  path.join(app, "next.config.ts"),
  [
    "",
    "(nextConfig as { turbopack?: Record<string, unknown> }).turbopack = { ...(nextConfig.turbopack ?? {}), root: " +
      JSON.stringify(rootDir) +
      " };",
    "",
  ].join("\n"),
);

const child = spawn(process.execPath, [path.join(app, "node_modules", "next", "dist", "bin", "next"), "dev", "-p", port], {
  cwd: app,
  stdio: "inherit",
  env: {
    ...process.env,
    DATABASE_URL: "",
    PGLITE_DIR: path.join(run, "pglite"),
    AURA_INPROCESS_WORKER: "false",
    AURA_SECRET_KEY: process.env.AURA_SECRET_KEY || "e2e-test-secret-key-not-for-production-0123456789",
    AURA_SETUP_TOKEN: process.env.AURA_SETUP_TOKEN || "e2e-setup-token",
    SEED_DEMO: "false",
    NEXT_TELEMETRY_DISABLED: "1",
  },
});

let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  try {
    if (process.platform === "win32" && child.pid) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
    else child.kill();
  } catch {}
  setTimeout(() => fs.rmSync(run, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }), 1500).unref?.();
};
for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.on(sig, () => { cleanup(); setTimeout(() => process.exit(0), 2000); });
child.on("exit", (code) => {
  cleanup();
  setTimeout(() => process.exit(code ?? 0), 2000);
});
