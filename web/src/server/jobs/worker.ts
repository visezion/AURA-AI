import os from "node:os";
import { eq, sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import { runAsSystem, runAsTenant } from "@/db/tenant";
import { jobs, organizations, workerHeartbeats, type Job } from "@/db/schema";
import { claimNext, complete, enqueue, fail, heartbeat, recoverExpired } from "./queue";

/** Thrown for failures that retrying cannot fix (bad input, policy refusal, missing configuration). */
export class PermanentError extends Error {}

export type JobContext = {
  db: Db;
  job: Job;
  workerId: string;
  signal: AbortSignal;
};

export type JobHandler = (ctx: JobContext) => Promise<unknown>;

export type WorkerOptions = {
  handlers: Record<string, JobHandler>;
  concurrency?: number;
  /** Maximum simultaneous jobs per kind (others wait). */
  kindLimits?: Record<string, number>;
  pollMs?: number;
  log?: (msg: string) => void;
  /** Per kind: called when a job is cancelled before it ran (Emergency stop), so its record can say why. */
  onCancelled?: Record<string, (db: Db, job: Job, reason: string) => Promise<unknown>>;
};

/** Recurring work, enqueued once per time bucket no matter how many workers run. */
const RECURRING: { kind: string; everySeconds: number; priority?: number; timeoutSeconds?: number }[] = [
  { kind: "publish.due", everySeconds: 60, priority: 5 },
  { kind: "orchestrator.tick", everySeconds: 300, priority: 3 },
  { kind: "sales.followups", everySeconds: 900 },
  { kind: "performance.collect", everySeconds: 3600 },
  { kind: "social.cadence", everySeconds: 3600 },
  { kind: "maintenance", everySeconds: 3600 },
  { kind: "growth.autopilot", everySeconds: 3600 },
  { kind: "outreach.send", everySeconds: 900 },
  // Narrated news Shorts: each video needs a minute or two of CPU (voice, frames, encoding); the first run also
  // downloads the voice model.
  { kind: "news.shorts", everySeconds: 3600, timeoutSeconds: 1800 },
  { kind: "social.replies", everySeconds: 3600, timeoutSeconds: 900 },
];

export async function scheduleRecurring(db: Db, now = Date.now()): Promise<void> {
  for (const r of RECURRING) {
    const bucket = Math.floor(now / 1000 / r.everySeconds);
    await enqueue(db, r.kind, {}, { idempotencyKey: `${r.kind}:${bucket}`, priority: r.priority ?? 0, maxAttempts: 2, ...(r.timeoutSeconds ? { timeoutSeconds: r.timeoutSeconds } : {}) });
  }
}

export class Worker {
  readonly id = `${os.hostname()}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
  private running = new Map<number, { kind: string; controller: AbortController; promise: Promise<void> }>();
  private stopped = false;
  private loop: Promise<void> | null = null;
  private readonly concurrency: number;
  private readonly pollMs: number;
  private readonly log: (msg: string) => void;

  constructor(
    private readonly db: Db,
    private readonly opts: WorkerOptions,
  ) {
    this.concurrency = opts.concurrency ?? 4;
    this.pollMs = opts.pollMs ?? 1000;
    this.log = opts.log ?? ((m) => console.log(`[worker] ${m}`));
  }

  start(): void {
    if (this.loop) return;
    // The loop claims jobs across organizations; each job then runs in its own tenant context.
    this.loop = runAsSystem(() => this.run());
  }

  /** Graceful stop: no new jobs; waits for running jobs up to `graceMs`, then aborts them. */
  async stop(graceMs = 25_000): Promise<void> {
    this.stopped = true;
    const all = Promise.all([...this.running.values()].map((r) => r.promise));
    const timer = new Promise((r) => setTimeout(r, graceMs));
    await Promise.race([all, timer]);
    for (const r of this.running.values()) r.controller.abort(new Error("Worker shutting down"));
    await Promise.allSettled([...this.running.values()].map((r) => r.promise));
    await this.loop;
    await runAsSystem(async () => await this.db.delete(workerHeartbeats).where(eq(workerHeartbeats.workerId, this.id))).catch(() => {});
  }

  /** Runs at most one claim cycle; used by tests. */
  async tick(): Promise<boolean> {
    if (this.running.size >= this.concurrency) return false;
    const busy = Object.entries(this.opts.kindLimits ?? {})
      .filter(([kind, limit]) => [...this.running.values()].filter((r) => r.kind === kind).length >= limit)
      .map(([kind]) => kind);
    const job = await runAsSystem(() => claimNext(this.db, this.id, busy));
    if (!job) return false;
    const controller = new AbortController();
    // Jobs of an organization run as that tenant; recurring cross-organization jobs run as system.
    const scoped = () => this.execute(job, controller);
    // A database error while recording a result must never become an unhandled rejection (it would crash
    // the worker process); the lease expires and recoverExpired() retries the job.
    const promise = (job.organizationId != null ? runAsTenant(job.organizationId, scoped) : runAsSystem(scoped))
      .catch((err) => this.log(`${job.kind}#${job.id} could not record its outcome: ${(err as Error)?.message ?? String(err)}`))
      .finally(() => this.running.delete(job.id));
    this.running.set(job.id, { kind: job.kind, controller, promise });
    return true;
  }

  /** Waits for every job currently running (tests). */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.running.values()].map((r) => r.promise));
  }

  private async run(): Promise<void> {
    let lastHousekeeping = 0;
    await this.db
      .insert(workerHeartbeats)
      .values({ workerId: this.id })
      .onConflictDoNothing()
      .catch(() => {});
    this.log(`started ${this.id} (concurrency ${this.concurrency})`);
    while (!this.stopped) {
      try {
        if (Date.now() - lastHousekeeping > 15_000) {
          lastHousekeeping = Date.now();
          const rec = await recoverExpired(this.db);
          if (rec.requeued || rec.dead) this.log(`recovered expired jobs: ${rec.requeued} requeued, ${rec.dead} dead-lettered`);
          await scheduleRecurring(this.db);
          await this.db
            .insert(workerHeartbeats)
            .values({ workerId: this.id })
            .onConflictDoUpdate({ target: workerHeartbeats.workerId, set: { lastSeenAt: new Date() } });
        }
        let claimed = false;
        while (!this.stopped && (await this.tick())) claimed = true;
        if (!claimed) await sleep(this.pollMs);
      } catch (err) {
        this.log(`loop error: ${(err as Error).message}`);
        await sleep(this.pollMs * 3);
      }
    }
  }

  private async execute(job: Job, controller: AbortController): Promise<void> {
    const handler = this.opts.handlers[job.kind];
    if (!handler) {
      await fail(this.db, job, this.id, `No handler for job kind "${job.kind}"`, { retryable: false });
      return;
    }

    // Organisation controls are checked at execution time, not only when the job was created.
    if (job.organizationId != null) {
      const [org] = await this.db.select().from(organizations).where(eq(organizations.id, job.organizationId));
      if (!org) {
        await fail(this.db, job, this.id, "Organization no longer exists", { retryable: false });
        return;
      }
      if (org.emergencyStop) {
        await this.db
          .update(jobs)
          .set({ status: "cancelled", lastError: "Emergency stop is on.", finishedAt: new Date(), lockedBy: null, leaseUntil: null })
          .where(eq(jobs.id, job.id));
        await this.opts.onCancelled?.[job.kind]?.(this.db, job, "Emergency stop is on.").catch((err) => this.log(`${job.kind}#${job.id} cancel hook failed: ${(err as Error)?.message ?? String(err)}`));
        return;
      }
      if (org.paused) {
        await query(
          this.db,
          sql`update jobs set status = 'queued', attempts = attempts - 1, locked_by = null, lease_until = null,
              run_at = now() + interval '5 minutes', last_error = 'Waiting: organization is paused.' where id = ${job.id}`,
        );
        return;
      }
    }

    const timeout = setTimeout(
      () => controller.abort(new Error(`Timed out after ${job.timeoutSeconds}s`)),
      job.timeoutSeconds * 1000,
    );
    const beat = setInterval(async () => {
      const alive = await heartbeat(this.db, job, this.id).catch(() => true);
      if (!alive) controller.abort(new Error("Job was cancelled"));
    }, 20_000);

    const started = Date.now();
    try {
      const result = await Promise.race([
        handler({ db: this.db, job, workerId: this.id, signal: controller.signal }),
        new Promise((_, reject) =>
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason ?? new Error("Aborted")), {
            once: true,
          }),
        ),
      ]);
      await complete(this.db, job, this.id, result);
      await query(this.db, sql`update worker_heartbeats set jobs_done = jobs_done + 1 where worker_id = ${this.id}`).catch(
        () => [],
      );
      this.log(`${job.kind}#${job.id} succeeded in ${Date.now() - started}ms`);
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      const outcome = await fail(this.db, job, this.id, message, { retryable: !(err instanceof PermanentError) });
      this.log(`${job.kind}#${job.id} failed (${outcome}): ${message}`);
    } finally {
      clearTimeout(timeout);
      clearInterval(beat);
    }
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
