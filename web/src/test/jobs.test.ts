import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createTestDb, makeOrg } from "./db";
import type { Db } from "@/db";
import { jobs } from "@/db/schema";
import { cancelJob, claimNext, enqueue, fail, recoverExpired } from "@/server/jobs/queue";
import { PermanentError, Worker, scheduleRecurring } from "@/server/jobs/worker";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(jobs);
});

const get = async (id: number) => (await db.select().from(jobs).where(eq(jobs.id, id)))[0];
const quiet = () => {};
const worker = (handlers: ConstructorParameters<typeof Worker>[1]["handlers"]) => new Worker(db, { handlers, log: quiet });

describe("queue", () => {
  it("enqueue is idempotent by key", async () => {
    const a = await enqueue(db, "k", { n: 1 }, { idempotencyKey: "same" });
    const b = await enqueue(db, "k", { n: 2 }, { idempotencyKey: "same" });
    expect(a).toBeGreaterThan(0);
    expect(b).toBeNull();
    expect(await db.select().from(jobs)).toHaveLength(1);
    // jobs without a key are never deduplicated
    expect(await enqueue(db, "k")).not.toBeNull();
    expect(await enqueue(db, "k")).not.toBeNull();
  });

  it("claimNext marks running, increments attempts, sets a lease; respects priority and runAt", async () => {
    const future = await enqueue(db, "later", {}, { runAt: new Date(Date.now() + 3_600_000) });
    const low = await enqueue(db, "low");
    const high = await enqueue(db, "high", {}, { priority: 9 });
    const first = await claimNext(db, "w1");
    expect(first?.id).toBe(high);
    expect(first?.status).toBe("running");
    expect(first?.attempts).toBe(1);
    expect(first?.lockedBy).toBe("w1");
    expect(first?.leaseUntil!.getTime()).toBeGreaterThan(Date.now());
    expect((await claimNext(db, "w1"))?.id).toBe(low);
    expect(await claimNext(db, "w1")).toBeNull();
    expect((await get(future!)).status).toBe("queued");
  });

  it("claimNext skips busy kinds", async () => {
    await enqueue(db, "busy");
    const other = await enqueue(db, "free");
    expect((await claimNext(db, "w", ["busy"]))?.id).toBe(other);
    expect(await claimNext(db, "w", ["busy"])).toBeNull();
  });

  it("two claimers never receive the same job", async () => {
    for (let i = 0; i < 10; i++) await enqueue(db, "p");
    const claim = async (id: string) => {
      const got: number[] = [];
      for (;;) {
        const j = await claimNext(db, id);
        if (!j) return got;
        got.push(j.id);
      }
    };
    const [a, b] = await Promise.all([claim("wa"), claim("wb")]);
    const all = [...a, ...b];
    expect(all).toHaveLength(10);
    expect(new Set(all).size).toBe(10);
    const rows = await db.select().from(jobs);
    expect(rows.every((r) => r.status === "running" && r.attempts === 1)).toBe(true);
  });

  it("fail() requeues in the future, then dead-letters after maxAttempts", async () => {
    const id = (await enqueue(db, "f", {}, { maxAttempts: 2 }))!;
    let job = (await claimNext(db, "w"))!;
    expect(await fail(db, job, "w", "boom")).toBe("retry");
    const queued = await get(id);
    expect(queued.status).toBe("queued");
    expect(queued.lastError).toBe("boom");
    expect(queued.lockedBy).toBeNull();
    expect(queued.runAt.getTime()).toBeGreaterThan(Date.now());

    await db.update(jobs).set({ runAt: new Date() }).where(eq(jobs.id, id));
    job = (await claimNext(db, "w"))!;
    expect(job.attempts).toBe(2);
    expect(await fail(db, job, "w", "boom again")).toBe("dead");
    const dead = await get(id);
    expect(dead.status).toBe("dead");
    expect(dead.finishedAt).not.toBeNull();
  });

  it("fail() with retryable:false dead-letters immediately; wrong worker cannot fail a job", async () => {
    const id = (await enqueue(db, "f"))!;
    const job = (await claimNext(db, "w"))!;
    await fail(db, job, "someone-else", "x");
    expect((await get(id)).status).toBe("running");
    expect(await fail(db, job, "w", "nope", { retryable: false })).toBe("dead");
    expect((await get(id)).status).toBe("dead");
  });

  it("recoverExpired requeues expired running jobs and dead-letters exhausted ones", async () => {
    const retry = (await enqueue(db, "r", {}, { maxAttempts: 3 }))!;
    const exhausted = (await enqueue(db, "e", {}, { maxAttempts: 1 }))!;
    const healthy = (await enqueue(db, "h", {}, { maxAttempts: 3 }))!;
    await claimNext(db, "w");
    await claimNext(db, "w");
    await claimNext(db, "w");
    await db.execute(sql`update jobs set lease_until = now() - interval '1 minute' where id in (${retry}, ${exhausted})`);
    expect(await recoverExpired(db)).toEqual({ requeued: 1, dead: 1 });
    const r = await get(retry);
    expect(r.status).toBe("queued");
    expect(r.lockedBy).toBeNull();
    expect(r.lastError).toMatch(/Worker stopped responding/);
    expect(r.runAt.getTime()).toBeGreaterThan(Date.now());
    expect((await get(exhausted)).status).toBe("dead");
    expect((await get(healthy)).status).toBe("running");
  });

  it("cancelJob cancels queued/running jobs of the org only once", async () => {
    const org = await makeOrg(db);
    const id = (await enqueue(db, "c", {}, { organizationId: org.id }))!;
    expect(await cancelJob(db, id, org.id)).toBe(true);
    expect((await get(id)).status).toBe("cancelled");
    expect(await cancelJob(db, id, org.id)).toBe(false);
  });

  it("scheduleRecurring creates each kind once per bucket", async () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 30);
    await scheduleRecurring(db, now);
    await scheduleRecurring(db, now + 5_000);
    const rows = await db.select().from(jobs);
    const kinds = rows.map((r) => r.kind).sort();
    expect(kinds).toEqual(["growth.autopilot", "maintenance", "news.shorts", "orchestrator.tick", "outreach.send", "performance.collect", "publish.due", "sales.followups", "social.cadence", "social.replies"]);
    // The news Shorts job gets a longer timeout than the default five minutes.
    expect(rows.find((r) => r.kind === "news.shorts")!.timeoutSeconds).toBe(1800);
    await scheduleRecurring(db, now + 61_000); // next minute bucket: only publish.due is new
    expect((await db.select().from(jobs)).filter((r) => r.kind === "publish.due")).toHaveLength(2);
    expect(await db.select().from(jobs)).toHaveLength(11);
  });
});

describe("Worker", () => {
  it("runs a job to succeeded with its result", async () => {
    const id = (await enqueue(db, "ok", { v: 2 }))!;
    const w = worker({ ok: async ({ job }) => ({ doubled: (job.payload.v as number) * 2 }) });
    expect(await w.tick()).toBe(true);
    await w.drain();
    const row = await get(id);
    expect(row.status).toBe("succeeded");
    expect(row.result).toEqual({ doubled: 4 });
    expect(row.leaseUntil).toBeNull();
    expect(await w.tick()).toBe(false);
  });

  it("a database error while running a job never becomes an unhandled rejection", async () => {
    const org = await makeOrg(db);
    const id = (await enqueue(db, "ok", {}, { organizationId: org.id }))!;
    const w = worker({ ok: async () => 1 });
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    const realSelect = db.select.bind(db);
    let calls = 0;
    // The first select is the claim; the second is the organisation lookup inside execute().
    const spy = vi.spyOn(db, "select").mockImplementation(((...a: unknown[]) => {
      if (++calls === 2) throw new Error("connection reset");
      return (realSelect as (...x: unknown[]) => unknown)(...a);
    }) as never);
    try {
      await w.tick();
      await w.drain();
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      spy.mockRestore();
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect((await get(id)).status).toBe("running"); // lease expiry recovers it later
  });

  it("PermanentError dead-letters immediately", async () => {
    const id = (await enqueue(db, "perm", {}, { maxAttempts: 5 }))!;
    const w = worker({
      perm: async () => {
        throw new PermanentError("bad input");
      },
    });
    await w.tick();
    await w.drain();
    const row = await get(id);
    expect(row.status).toBe("dead");
    expect(row.lastError).toBe("bad input");
  });

  it("an ordinary error retries", async () => {
    const id = (await enqueue(db, "flaky", {}, { maxAttempts: 3 }))!;
    const w = worker({
      flaky: async () => {
        throw new Error("transient");
      },
    });
    await w.tick();
    await w.drain();
    expect((await get(id)).status).toBe("queued");
  });

  it("a job with no handler is dead-lettered", async () => {
    const id = (await enqueue(db, "unknown"))!;
    const w = worker({});
    await w.tick();
    await w.drain();
    const row = await get(id);
    expect(row.status).toBe("dead");
    expect(row.lastError).toMatch(/No handler/);
  });

  it("pushes back jobs of a paused org without consuming an attempt", async () => {
    const org = await makeOrg(db, { paused: true });
    const id = (await enqueue(db, "ok", {}, { organizationId: org.id }))!;
    let ran = false;
    const w = worker({ ok: async () => void (ran = true) });
    await w.tick();
    await w.drain();
    const row = await get(id);
    expect(ran).toBe(false);
    expect(row.status).toBe("queued");
    expect(row.attempts).toBe(0);
    expect(row.runAt.getTime()).toBeGreaterThan(Date.now() + 60_000);
  });

  it("cancels jobs of an emergency-stopped org", async () => {
    const org = await makeOrg(db, { emergencyStop: true });
    const id = (await enqueue(db, "ok", {}, { organizationId: org.id }))!;
    let ran = false;
    const w = worker({ ok: async () => void (ran = true) });
    await w.tick();
    await w.drain();
    expect(ran).toBe(false);
    expect((await get(id)).status).toBe("cancelled");
  });

  it("aborts a handler that exceeds timeoutSeconds", async () => {
    const id = (await enqueue(db, "slow", {}, { timeoutSeconds: 1, maxAttempts: 1 }))!;
    let aborted = false;
    const w = worker({
      slow: ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => (aborted = true));
          setTimeout(resolve, 3000);
        }),
    });
    await w.tick();
    await w.drain();
    const row = await get(id);
    expect(aborted).toBe(true);
    expect(row.status).toBe("dead");
    expect(row.lastError).toMatch(/Timed out/);
  });

  it("timed-out jobs with attempts left are retried", async () => {
    const id = (await enqueue(db, "slow", {}, { timeoutSeconds: 1, maxAttempts: 3 }))!;
    const w = worker({ slow: ({ signal }) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(signal.reason))) });
    await w.tick();
    await w.drain();
    const row = await get(id);
    expect(row.status).toBe("queued");
    expect(row.lastError).toMatch(/Timed out/);
  });
});
