import { and, eq, inArray, sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import { jobs, type Job } from "@/db/schema";

export type EnqueueOptions = {
  organizationId?: number | null;
  runAt?: Date;
  priority?: number;
  maxAttempts?: number;
  timeoutSeconds?: number;
  /** Same key = same job. A second enqueue with an existing key is ignored. */
  idempotencyKey?: string;
};

/** Adds a job. Returns the job id, or null when a job with this idempotency key already exists. */
export async function enqueue(
  db: Db,
  kind: string,
  payload: Record<string, unknown> = {},
  opts: EnqueueOptions = {},
): Promise<number | null> {
  const rows = await db
    .insert(jobs)
    .values({
      kind,
      payload,
      organizationId: opts.organizationId ?? null,
      runAt: opts.runAt ?? new Date(),
      priority: opts.priority ?? 0,
      maxAttempts: opts.maxAttempts ?? 3,
      timeoutSeconds: opts.timeoutSeconds ?? 300,
      idempotencyKey: opts.idempotencyKey ?? null,
    })
    .onConflictDoNothing({ target: jobs.idempotencyKey })
    .returning({ id: jobs.id });
  return rows[0]?.id ?? null;
}

/**
 * Atomically claims the next runnable job. SKIP LOCKED lets many workers claim in parallel without
 * taking the same job. `kinds` limits which job kinds this worker accepts; `busyKinds` are kinds
 * already at their concurrency limit.
 */
export async function claimNext(db: Db, workerId: string, busyKinds: string[] = []): Promise<Job | null> {
  const exclude = busyKinds.length
    ? sql`and kind not in (${sql.join(
        busyKinds.map((k) => sql`${k}`),
        sql`, `,
      )})`
    : sql``;
  const rows = await query<Record<string, unknown>>(
    db,
    sql`
    update jobs set
      status = 'running',
      attempts = attempts + 1,
      locked_by = ${workerId},
      lease_until = now() + make_interval(secs => timeout_seconds),
      heartbeat_at = now(),
      updated_at = now()
    where id = (
      select id from jobs
      where status = 'queued' and run_at <= now() ${exclude}
      order by priority desc, run_at asc, id asc
      limit 1
      for update skip locked
    )
    returning id`,
  );
  const id = rows[0]?.id;
  if (id == null) return null;
  const [job] = await db.select().from(jobs).where(eq(jobs.id, Number(id)));
  return job ?? null;
}

/** Extends the lease while a long job is still working. Returns false if the job was cancelled. */
export async function heartbeat(db: Db, job: Job, workerId: string): Promise<boolean> {
  const rows = await db
    .update(jobs)
    .set({
      heartbeatAt: new Date(),
      leaseUntil: sql`now() + make_interval(secs => ${job.timeoutSeconds})`,
      updatedAt: new Date(),
    })
    .where(and(eq(jobs.id, job.id), eq(jobs.status, "running"), eq(jobs.lockedBy, workerId)))
    .returning({ id: jobs.id });
  return rows.length > 0;
}

export async function complete(db: Db, job: Job, workerId: string, result: unknown): Promise<void> {
  await db
    .update(jobs)
    .set({ status: "succeeded", result: result ?? null, lastError: null, leaseUntil: null, finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(jobs.id, job.id), eq(jobs.lockedBy, workerId), eq(jobs.status, "running")));
}

/** Exponential backoff with full jitter: up to 30s, 60s, 120s … capped at one hour. */
export function backoffSeconds(attempt: number): number {
  const ceiling = Math.min(3600, 30 * 2 ** Math.max(0, attempt - 1));
  return Math.max(5, Math.round(Math.random() * ceiling));
}

/** Records a failure: retries later, or moves to the dead-letter state after the last attempt. */
export async function fail(
  db: Db,
  job: Job,
  workerId: string,
  error: string,
  opts: { retryable?: boolean } = {},
): Promise<"retry" | "dead"> {
  const retry = opts.retryable !== false && job.attempts < job.maxAttempts;
  await db
    .update(jobs)
    .set(
      retry
        ? {
            status: "queued",
            lastError: error.slice(0, 2000),
            runAt: new Date(Date.now() + backoffSeconds(job.attempts) * 1000),
            lockedBy: null,
            leaseUntil: null,
            updatedAt: new Date(),
          }
        : {
            status: "dead",
            lastError: error.slice(0, 2000),
            lockedBy: null,
            leaseUntil: null,
            finishedAt: new Date(),
            updatedAt: new Date(),
          },
    )
    .where(and(eq(jobs.id, job.id), eq(jobs.lockedBy, workerId)));
  return retry ? "retry" : "dead";
}

/**
 * Crash recovery: a running job whose lease expired belongs to a worker that died or hung.
 * It is retried if attempts remain, otherwise dead-lettered.
 */
export async function recoverExpired(db: Db): Promise<{ requeued: number; dead: number }> {
  const requeued = await query<{ id: number }>(
    db,
    sql`update jobs set status = 'queued', locked_by = null, lease_until = null, updated_at = now(),
          last_error = coalesce(last_error, '') || case when last_error is null then '' else ' | ' end || 'Worker stopped responding; retrying.',
          run_at = now() + interval '10 seconds'
        where status = 'running' and lease_until < now() and attempts < max_attempts returning id`,
  );
  const dead = await query<{ id: number }>(
    db,
    sql`update jobs set status = 'dead', locked_by = null, lease_until = null, updated_at = now(), finished_at = now(),
          last_error = 'Worker stopped responding and no attempts remain.'
        where status = 'running' and lease_until < now() and attempts >= max_attempts returning id`,
  );
  return { requeued: requeued.length, dead: dead.length };
}

export async function cancelJob(db: Db, jobId: number, organizationId: number): Promise<boolean> {
  const rows = await db
    .update(jobs)
    .set({ status: "cancelled", finishedAt: new Date(), updatedAt: new Date(), lockedBy: null, leaseUntil: null })
    .where(and(eq(jobs.id, jobId), eq(jobs.organizationId, organizationId), inArray(jobs.status, ["queued", "running"])))
    .returning({ id: jobs.id });
  return rows.length > 0;
}

/** Cancels all pending work for an organization (used by the stop and emergency controls). */
export async function cancelOrganizationJobs(db: Db, organizationId: number): Promise<number> {
  const rows = await db
    .update(jobs)
    .set({ status: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(jobs.organizationId, organizationId), eq(jobs.status, "queued")))
    .returning({ id: jobs.id });
  return rows.length;
}

export async function retryDeadJob(db: Db, jobId: number, organizationId: number): Promise<boolean> {
  const rows = await db
    .update(jobs)
    .set({ status: "queued", attempts: 0, runAt: new Date(), lastError: null, finishedAt: null, updatedAt: new Date() })
    .where(and(eq(jobs.id, jobId), eq(jobs.organizationId, organizationId), inArray(jobs.status, ["dead", "failed", "cancelled"])))
    .returning({ id: jobs.id });
  return rows.length > 0;
}
