import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb } from "./db";
import { query } from "@/db";
import { readSecretEnv } from "@/server/crypto";
import { GET as metrics } from "@/app/api/metrics/route";

const read = (f: string) => fs.readFileSync(path.join(process.cwd(), f), "utf8");

describe("secret files", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("prefers NAME_FILE, trims it, and falls back to NAME", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aura-secret-"));
    const file = path.join(dir, "k");
    fs.writeFileSync(file, "  from-file-value\r\n");
    process.env.OPS_TEST_SECRET = "from-env";
    expect(readSecretEnv("OPS_TEST_SECRET")).toBe("from-env");
    process.env.OPS_TEST_SECRET_FILE = file;
    expect(readSecretEnv("OPS_TEST_SECRET")).toBe("from-file-value");
    process.env.OPS_TEST_SECRET_FILE = "";
    expect(readSecretEnv("OPS_TEST_SECRET")).toBe("from-env");
    fs.rmSync(dir, { recursive: true });
  });

  it("fails loudly when the file cannot be read, and returns undefined when nothing is set", () => {
    process.env.OPS_TEST_SECRET_FILE = path.join(os.tmpdir(), "does-not-exist-aura");
    expect(() => readSecretEnv("OPS_TEST_SECRET")).toThrow(/OPS_TEST_SECRET_FILE/);
    delete process.env.OPS_TEST_SECRET_FILE;
    delete process.env.OPS_TEST_SECRET;
    expect(readSecretEnv("OPS_TEST_SECRET")).toBeUndefined();
  });
});

describe("/api/metrics access", () => {
  const saved = process.env.METRICS_TOKEN;
  afterEach(() => {
    if (saved === undefined) delete process.env.METRICS_TOKEN;
    else process.env.METRICS_TOKEN = saved;
  });

  it("is 404 without a token, 401 with a wrong one", async () => {
    delete process.env.METRICS_TOKEN;
    expect((await metrics(new Request("http://x/api/metrics"))).status).toBe(404);
    process.env.METRICS_TOKEN = "right-token";
    expect((await metrics(new Request("http://x/api/metrics"))).status).toBe(401);
    const bad = new Request("http://x/api/metrics", { headers: { authorization: "Bearer wrong" } });
    expect((await metrics(bad)).status).toBe(401);
  });
});

describe("deployment files", () => {
  const compose = read("docker-compose.yml");

  it("runs the worker separately, with shared data volume, RLS and limits", () => {
    expect(compose).toContain('AURA_INPROCESS_WORKER: "false"');
    expect(compose).toContain("AURA_RLS: ${AURA_RLS:-on}");
    expect(compose).toMatch(/appdata:\/data/);
    expect(compose).toContain("target: worker");
    expect((compose.match(/memory:/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(compose).toContain("postgres:18-alpine");
  });

  it("installs ffmpeg and runs as the non-root node user in both images", () => {
    const docker = read("Dockerfile");
    // Web on Alpine; the worker on Debian, because the Kokoro voice (onnxruntime) has no Alpine build.
    expect((docker.match(/apk add --no-cache ffmpeg/g) ?? []).length).toBe(1);
    expect(docker).toMatch(/apt-get install -y --no-install-recommends ffmpeg tini procps/);
    expect(docker).toMatch(/FROM node:24-bookworm-slim AS worker\s/);
    expect(docker).toContain("ONNXRUNTIME_NODE_INSTALL_CUDA=skip");
    expect((docker.match(/^USER node$/gm) ?? []).length).toBe(2);
  });

  it("keeps secrets out of tracked files and lists the new variables in .env.example", () => {
    const env = read(".env.example");
    for (const name of ["AURA_SECRET_KEY_FILE", "POSTGRES_PASSWORD_FILE", "METRICS_TOKEN", "AURA_RLS", "AURA_IMAGE_TAG"]) {
      expect(env).toContain(name);
    }
    expect(env).not.toMatch(/^AURA_SECRET_KEY=.+/m);
    expect(env).not.toMatch(/^POSTGRES_PASSWORD=.+/m);
  });

  it("does not pipe downloads into a shell in deploy.sh", () => {
    const deploy = read("scripts/deploy.sh");
    expect(deploy).not.toMatch(/curl[^\n]*\|\s*(sudo\s+)?(ba)?sh/);
  });
});

describe("health and metrics SQL", () => {
  it("runs against a migrated database", async () => {
    const { db, close } = await createTestDb();
    const applied = await query<{ n: string }>(db, sql`select count(*)::text as n from drizzle.__drizzle_migrations`);
    const journal = JSON.parse(read("drizzle/meta/_journal.json")) as { entries: unknown[] };
    expect(Number(applied[0].n)).toBe(journal.entries.length);
    const q = await query<{ age: number | null }>(
      db,
      sql`select extract(epoch from (now() - min(run_at)))::float as age from jobs where status = 'queued' and run_at <= now()`,
    );
    expect(q[0].age).toBeNull();
    await query(db, sql`select worker_id, extract(epoch from (now() - last_seen_at))::float as age, jobs_done from worker_heartbeats`);
    const spend = await query<{ micros: string }>(
      db,
      sql`select coalesce(sum(cost_micros), 0)::text as micros from ai_usage where status = 'ok' and created_at >= date_trunc('day', now())`,
    );
    expect(spend[0].micros).toBe("0");
    await close();
  });
});
