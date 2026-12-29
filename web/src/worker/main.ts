/**
 * Standalone background worker: `pnpm worker` (production: its own container).
 * Runs scheduled marketing work while nobody has the web interface open.
 */
import { getDb } from "@/db";
import { JOB_CANCEL_HOOKS, JOB_KIND_LIMITS, handlers } from "@/server/jobs/handlers";
import { Worker } from "@/server/jobs/worker";

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error(
      "The standalone worker needs DATABASE_URL (a PostgreSQL server). Without it, the web server runs the worker itself.",
    );
    process.exit(1);
  }
  process.env.AURA_PROCESS_ROLE = "worker"; // never issue a setup token from this process
  const db = await getDb();
  const worker = new Worker(db, {
    handlers,
    kindLimits: JOB_KIND_LIMITS,
    onCancelled: JOB_CANCEL_HOOKS,
    concurrency: Number(process.env.WORKER_CONCURRENCY ?? 4),
  });
  worker.start();

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[worker] ${signal} received, finishing running jobs…`);
    await worker.stop(Number(process.env.WORKER_GRACE_MS ?? 25_000));
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("[worker] fatal:", err);
  process.exit(1);
});
