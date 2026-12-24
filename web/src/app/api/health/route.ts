import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { getSystemDb, query } from "@/db";

export const dynamic = "force-dynamic";

const WORKER_FRESH_SECONDS = 120;
const QUEUE_STALE_SECONDS = 1800;

function expectedMigrations(): number | null {
  try {
    const file = path.join(process.cwd(), "drizzle", "meta", "_journal.json");
    const journal = JSON.parse(fs.readFileSync(file, "utf8")) as { entries?: unknown[] };
    return journal.entries?.length ?? null;
  } catch {
    return null;
  }
}

/**
 * Health for uptime monitors and Docker. No secrets, no tenant data.
 *   /api/health?live=1  database + migrations only (Docker healthcheck for web; avoids a web<->worker start deadlock)
 *   /api/health         also requires a fresh worker heartbeat (when a worker should exist) and a non-stale queue
 * A worker is expected in production unless AURA_WORKER_EXPECTED=false (it is always expected when set to "true").
 */
export async function GET(req: Request) {
  const live = new URL(req.url).searchParams.has("live");
  const version = process.env.AURA_VERSION ?? "dev";
  const checks: Record<string, boolean | null> = { database: false, migrations: null, worker: null, queue: null };
  let queueOldestPendingSeconds: number | null = null;
  let workerAgeSeconds: number | null = null;

  try {
    const db = await getSystemDb();
    await db.execute(sql`select 1`);
    checks.database = true;

    const expected = expectedMigrations();
    try {
      const rows = await query<{ n: string }>(db, sql`select count(*)::text as n from drizzle.__drizzle_migrations`);
      const applied = Number(rows[0]?.n ?? 0);
      checks.migrations = expected === null ? applied > 0 : applied >= expected;
    } catch {
      checks.migrations = false;
    }

    if (!live) {
      const workerExpected =
        process.env.AURA_WORKER_EXPECTED === "true" ||
        (process.env.NODE_ENV === "production" && process.env.AURA_WORKER_EXPECTED !== "false");
      const hb = await query<{ age: number | null }>(
        db,
        sql`select extract(epoch from (now() - max(last_seen_at)))::float as age from worker_heartbeats`,
      );
      workerAgeSeconds = hb[0]?.age == null ? null : Math.round(Number(hb[0].age));
      checks.worker = workerExpected ? workerAgeSeconds !== null && workerAgeSeconds < WORKER_FRESH_SECONDS : true;

      const q = await query<{ age: number | null }>(
        db,
        sql`select extract(epoch from (now() - min(run_at)))::float as age from jobs where status = 'queued' and run_at <= now()`,
      );
      queueOldestPendingSeconds = q[0]?.age == null ? 0 : Math.max(0, Math.round(Number(q[0].age)));
      checks.queue = !workerExpected || queueOldestPendingSeconds < QUEUE_STALE_SECONDS;
    }
  } catch {
    // fall through: database stays false
  }

  const ok = Object.values(checks).every((v) => v !== false);
  return NextResponse.json(
    { ok, version, checks, workerAgeSeconds, queueOldestPendingSeconds },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
