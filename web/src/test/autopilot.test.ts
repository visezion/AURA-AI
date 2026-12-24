import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { auditLog, competitors, experiments, jobs, opportunities, products, strategies } from "@/db/schema";
import { AUTOPILOT_CADENCE_DAYS, growthAutopilot } from "@/server/agents/autopilot";
import { createTestDb, makeOrg } from "./db";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

async function setup(level: number, opts: { autonomous?: boolean; paused?: boolean } = {}) {
  const org = await makeOrg(db, { autonomyLevel: level, paused: opts.paused ?? false });
  const [product] = await db
    .insert(products)
    .values({ organizationId: org.id, slug: `ap-${org.id}`, name: "P", autonomous: opts.autonomous ?? true })
    .returning();
  return { org, product: product! };
}
const intelJobs = async (orgId: number) =>
  (await db.select().from(jobs).where(and(eq(jobs.organizationId, orgId), eq(jobs.kind, "intel.run")))).map((j) => (j.payload as { task: string }).task);

describe("growth autopilot", () => {
  it("queues every research task once per cadence period", async () => {
    const { org } = await setup(3);
    const now = new Date("2026-12-24T10:00:00Z");
    await growthAutopilot(db, now);
    await growthAutopilot(db, new Date(now.getTime() + 3_600_000)); // an hour later: nothing new
    const tasks = await intelJobs(org.id);
    expect(tasks.sort()).toEqual(Object.keys(AUTOPILOT_CADENCE_DAYS).sort());
  });

  it("skips paused organisations and non-autonomous products", async () => {
    const a = await setup(5, { paused: true });
    const b = await setup(5, { autonomous: false });
    await growthAutopilot(db);
    expect(await intelJobs(a.org.id)).toEqual([]);
    expect(await intelJobs(b.org.id)).toEqual([]);
  });

  it("makes no person decisions below level 5", async () => {
    const { org, product } = await setup(4);
    const [s] = await db.insert(strategies).values({ organizationId: org.id, productId: product.id, title: "S" }).returning();
    const [c] = await db.insert(competitors).values({ organizationId: org.id, productId: product.id, name: "C", website: "https://c.example" }).returning();
    await growthAutopilot(db);
    expect((await db.select().from(strategies).where(eq(strategies.id, s!.id)))[0]!.status).toBe("draft");
    expect((await db.select().from(competitors).where(eq(competitors.id, c!.id)))[0]!.status).toBe("candidate");
  });

  it("at level 5 activates a draft strategy, starts planned experiments, confirms competitors with a website — and audits it", async () => {
    const { org, product } = await setup(5);
    const [s] = await db.insert(strategies).values({ organizationId: org.id, productId: product.id, title: "S" }).returning();
    const [e] = await db
      .insert(experiments)
      .values({ organizationId: org.id, productId: product.id, hypothesis: "h", metric: "clicks", result: { plan: { durationDays: 14 } } })
      .returning();
    const [withSite] = await db.insert(competitors).values({ organizationId: org.id, productId: product.id, name: "A", website: "https://a.example" }).returning();
    const [noSite] = await db.insert(competitors).values({ organizationId: org.id, productId: product.id, name: "B" }).returning();
    const now = new Date("2026-12-24T10:00:00Z");
    await growthAutopilot(db, now);
    expect((await db.select().from(strategies).where(eq(strategies.id, s!.id)))[0]!.status).toBe("active");
    const [exp] = await db.select().from(experiments).where(eq(experiments.id, e!.id));
    expect(exp!.status).toBe("running");
    expect(exp!.endAt!.getTime() - now.getTime()).toBe(14 * 86_400_000);
    expect((await db.select().from(competitors).where(eq(competitors.id, withSite!.id)))[0]!.status).toBe("confirmed");
    expect((await db.select().from(competitors).where(eq(competitors.id, noSite!.id)))[0]!.status).toBe("candidate");
    const actions = (await db.select().from(auditLog).where(eq(auditLog.organizationId, org.id))).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["strategy.activate", "experiment.started", "competitor.confirmed"]));
  });

  it("at level 5 asks for a strategy from a strong opportunity when none exists", async () => {
    const { org, product } = await setup(5);
    await db.insert(opportunities).values({ organizationId: org.id, productId: product.id, title: "weak", score: 30, dedupeKey: `w${org.id}` });
    const [strong] = await db.insert(opportunities).values({ organizationId: org.id, productId: product.id, title: "strong", score: 70, dedupeKey: `s${org.id}` }).returning();
    await growthAutopilot(db);
    const strat = (await db.select().from(jobs).where(and(eq(jobs.organizationId, org.id), eq(jobs.kind, "intel.run")))).filter((j) => (j.payload as { task: string }).task === "strategy");
    expect(strat).toHaveLength(1);
    expect((strat[0]!.payload as { opportunityId: number }).opportunityId).toBe(strong!.id);
  });
});
