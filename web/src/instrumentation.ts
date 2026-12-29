/**
 * Runs once when the Next.js server starts. With the embedded development database (no DATABASE_URL)
 * only this process can open the data, so the background worker runs inside the web server.
 * In production a separate worker container runs instead (set AURA_INPROCESS_WORKER=true to keep
 * a single-container setup).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const inProcess =
    process.env.AURA_INPROCESS_WORKER === "true" || (!process.env.DATABASE_URL && process.env.AURA_INPROCESS_WORKER !== "false");
  if (!inProcess) return;

  const { getDb } = await import("@/db");
  const { Worker } = await import("@/server/jobs/worker");
  const { handlers, JOB_CANCEL_HOOKS, JOB_KIND_LIMITS } = await import("@/server/jobs/handlers");
  const db = await getDb();
  const g = globalThis as unknown as { __auraWorker?: InstanceType<typeof Worker> };
  if (g.__auraWorker) return;
  g.__auraWorker = new Worker(db, { handlers, kindLimits: JOB_KIND_LIMITS, onCancelled: JOB_CANCEL_HOOKS, concurrency: 2 });
  g.__auraWorker.start();
}
