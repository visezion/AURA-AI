import crypto from "node:crypto";
import { sql } from "drizzle-orm";
import { getSystemDb, query } from "@/db";

export const dynamic = "force-dynamic";

function authorized(req: Request, token: string): boolean {
  const header = req.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(token).digest();
  return crypto.timingSafeEqual(a, b);
}

const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

/** Prometheus text exposition. Aggregates only; 404 unless METRICS_TOKEN is set; bearer-protected. */
export async function GET(req: Request) {
  const token = process.env.METRICS_TOKEN;
  if (!token) return new Response("Not found", { status: 404 });
  if (!authorized(req, token)) return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });

  const out: string[] = [];
  const metric = (name: string, help: string, type: "gauge" | "counter", lines: string[]) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...lines);
  };
  try {
    const db = await getSystemDb();
    const jobs = await query<{ kind: string; status: string; n: string }>(
      db,
      sql`select kind, status, count(*)::text as n from jobs group by kind, status order by kind, status`,
    );
    metric(
      "aura_jobs",
      "Jobs by kind and status.",
      "gauge",
      jobs.map((j) => `aura_jobs{kind="${esc(j.kind)}",status="${esc(j.status)}"} ${j.n}`),
    );
    const q = await query<{ age: number | null }>(
      db,
      sql`select extract(epoch from (now() - min(run_at)))::float as age from jobs where status = 'queued' and run_at <= now()`,
    );
    metric("aura_queue_oldest_pending_seconds", "Age of the oldest runnable queued job.", "gauge", [
      `aura_queue_oldest_pending_seconds ${Math.max(0, Math.round(Number(q[0]?.age ?? 0)))}`,
    ]);
    const hb = await query<{ worker_id: string; age: number; jobs_done: number }>(
      db,
      sql`select worker_id, extract(epoch from (now() - last_seen_at))::float as age, jobs_done from worker_heartbeats`,
    );
    metric(
      "aura_worker_heartbeat_age_seconds",
      "Seconds since each worker last reported.",
      "gauge",
      hb.map((w) => `aura_worker_heartbeat_age_seconds{worker="${esc(w.worker_id)}"} ${Math.round(Number(w.age))}`),
    );
    metric(
      "aura_worker_jobs_done_total",
      "Jobs finished per worker since it started.",
      "counter",
      hb.map((w) => `aura_worker_jobs_done_total{worker="${esc(w.worker_id)}"} ${Number(w.jobs_done)}`),
    );
    const spend = await query<{ micros: string | null }>(
      db,
      sql`select coalesce(sum(cost_micros), 0)::text as micros from ai_usage where status = 'ok' and created_at >= date_trunc('day', now())`,
    );
    metric("aura_ai_spend_today_micros", "AI spend today across all organizations, in millionths of a currency unit.", "gauge", [
      `aura_ai_spend_today_micros ${spend[0]?.micros ?? 0}`,
    ]);
    metric("aura_up", "1 when the database answered.", "gauge", ["aura_up 1"]);
  } catch {
    return new Response("# HELP aura_up 1 when the database answered.\n# TYPE aura_up gauge\naura_up 0\n", {
      status: 503,
      headers: { "Content-Type": "text/plain; version=0.0.4" },
    });
  }
  return new Response(out.join("\n") + "\n", {
    headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" },
  });
}
