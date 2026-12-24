import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { entityLinks, findings, opportunities, strategies } from "@/db/schema";

const runAI = vi.fn();
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => runAI(...a) }));

import { runOpportunityScoring } from "@/server/agents/opportunity";
import { runStrategyStudio } from "@/server/agents/strategy-studio";
import { DEFAULT_WEIGHTS, confidenceScore, effectiveWeights, evidenceScore, weightedScore } from "@/server/scoring";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());
beforeEach(() => runAI.mockReset());

const soon = new Date(Date.now() + 20 * 86_400_000);
async function addFinding(orgId: number, productId: number, n: number, over: Partial<typeof findings.$inferInsert> = {}) {
  const [f] = await db
    .insert(findings)
    .values({ organizationId: orgId, productId, category: "pain", claimType: "fact", title: `Finding ${n}`, confidence: 80, freshUntil: soon, agent: "market", dedupeKey: `k${orgId}-${productId}-${n}-${Math.random()}`, ...over })
    .returning();
  return f;
}
const scoreSet = (v: number) => Object.fromEntries(["demand", "relevance", "pain", "advantage", "revenue", "ease", "cost", "alignment", "risk"].map((c) => [c, { value: v, reason: "r" }]));
const aiOpp = (over: Record<string, unknown> = {}) => ({
  title: "Answer questions on forums",
  description: "d",
  audience: "devs",
  findingIds: [] as number[],
  scores: scoreSet(70),
  recommendedStrategy: "s",
  requiredResources: "time",
  estimatedCostUsd: 0,
  expectedOutcomes: "some visits",
  executionRequirements: "e",
  risks: "none",
  successMetrics: ["replies"],
  ...over,
});
const ok = (data: unknown) => ({ ok: true, data, text: "", model: "m", provider: "p", costMicros: 0 });

describe("scoring", () => {
  it("merges org weights, ignores unknown keys and clamps", () => {
    const w = effectiveWeights({ scoringWeights: { demand: 99, risk: -3, bogus: 5, ease: 2 } });
    expect(w.demand).toBe(10);
    expect(w.risk).toBe(0);
    expect(w.ease).toBe(2);
    expect(w.pain).toBe(DEFAULT_WEIGHTS.pain);
    expect("bogus" in w).toBe(false);
  });
  it("weightedScore renormalises over present criteria", () => {
    expect(weightedScore({ demand: { value: 80 } })).toBe(80);
    expect(weightedScore({ demand: { value: 100 }, ease: { value: 0 } }, { ...DEFAULT_WEIGHTS, demand: 3, ease: 1 })).toBe(75);
    expect(weightedScore({})).toBe(0);
  });
  it("evidence and confidence rise with strength", () => {
    const f = (claimType: "fact" | "inference" | "hypothesis", confidence = 80) => ({ claimType, confidence, freshUntil: soon });
    expect(evidenceScore([])).toBe(0);
    expect(evidenceScore([f("fact"), f("fact"), f("fact")])).toBeGreaterThan(evidenceScore([f("hypothesis")]));
    expect(evidenceScore([f("fact")])).toBeGreaterThan(evidenceScore([f("inference")]));
    expect(evidenceScore([{ ...f("fact"), freshUntil: new Date(0) }])).toBeLessThan(evidenceScore([f("fact")]));
    expect(confidenceScore([f("fact", 90), f("hypothesis", 10)])).toBeGreaterThan(50);
  });
});

describe("runOpportunityScoring", () => {
  it("blocks without findings and without AI, creating nothing", async () => {
    const org = await makeOrg(db);
    const p = await makeProduct(db, org.id);
    const r1 = await runOpportunityScoring(db, { organizationId: org.id, productId: p.id });
    expect(r1.blocked).toMatch(/market research/i);
    await addFinding(org.id, p.id, 1);
    runAI.mockResolvedValue({ ok: false, reason: "not_configured", message: "none", costMicros: 0 });
    const r2 = await runOpportunityScoring(db, { organizationId: org.id, productId: p.id });
    expect(r2.blocked).toBeTruthy();
    expect(await db.select().from(opportunities).where(eq(opportunities.organizationId, org.id))).toHaveLength(0);
  });

  it("overrides evidence/confidence, drops foreign findings, labels estimates, links findings", async () => {
    const org = await makeOrg(db);
    const other = await makeOrg(db);
    const p = await makeProduct(db, org.id);
    const po = await makeProduct(db, other.id);
    const mine = await addFinding(org.id, p.id, 1, { claimType: "hypothesis", confidence: 30 });
    const foreign = await addFinding(other.id, po.id, 1);
    runAI.mockResolvedValue(
      ok({
        opportunities: [
          aiOpp({ findingIds: [mine.id, foreign.id], scores: { ...scoreSet(70), evidence: { value: 100, reason: "x" } } }),
          aiOpp({ title: "Only foreign", findingIds: [foreign.id] }),
        ],
      }),
    );
    const r = await runOpportunityScoring(db, { organizationId: org.id, productId: p.id });
    expect(r.created).toBe(1);
    const rows = await db.select().from(opportunities).where(eq(opportunities.organizationId, org.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].findingIds).toEqual([mine.id]);
    expect(rows[0].scores.evidence!.value).toBeLessThan(60);
    expect(rows[0].scores.confidence!.value).toBe(30);
    expect(rows[0].expectedOutcomes).toMatch(/^Estimate:/);
    const links = await db.select().from(entityLinks).where(and(eq(entityLinks.organizationId, org.id), eq(entityLinks.relation, "supported_by")));
    expect(links).toHaveLength(1);
  });

  it("keeps a person's status on re-run and flags non-zero cost in zero-budget mode", async () => {
    const org = await makeOrg(db, { zeroBudget: true });
    const p = await makeProduct(db, org.id);
    const f = await addFinding(org.id, p.id, 1);
    runAI.mockResolvedValue(ok({ opportunities: [aiOpp({ findingIds: [f.id], estimatedCostUsd: 50 })] }));
    await runOpportunityScoring(db, { organizationId: org.id, productId: p.id });
    const [first] = await db.select().from(opportunities).where(eq(opportunities.organizationId, org.id));
    expect(first.risks).toMatch(/Zero-budget/);
    expect(first.estimatedCostMicros).toBe(50_000_000);
    await db.update(opportunities).set({ status: "prioritized" }).where(eq(opportunities.id, first.id));
    await runOpportunityScoring(db, { organizationId: org.id, productId: p.id });
    const rows = await db.select().from(opportunities).where(eq(opportunities.organizationId, org.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("prioritized");
  });
});

describe("runStrategyStudio", () => {
  it("drafts a strategy, drops paid channels in zero-budget mode and marks the opportunity planned", async () => {
    const org = await makeOrg(db, { zeroBudget: true });
    const p = await makeProduct(db, org.id);
    const f = await addFinding(org.id, p.id, 1);
    const [opp] = await db
      .insert(opportunities)
      .values({ organizationId: org.id, productId: p.id, title: "T", findingIds: [f.id], score: 80, dedupeKey: "d1" })
      .returning();
    runAI.mockResolvedValue(
      ok({
        title: "Plan",
        objective: "o",
        audience: "a",
        positioning: "p",
        channels: [
          { channel: "seo_article", why: "w", costUsd: 0 },
          { channel: "paid_ads", why: "w", costUsd: 100 },
          { channel: "x", why: "w", costUsd: 0 },
        ],
        contentPlan: [{ type: "article", title: "t", channel: "seo_article", angle: "", notes: "" }, { type: "post", title: "t", channel: "paid_ads", angle: "", notes: "" }],
        schedule: "weekly",
        kpis: [{ metric: "visits", target: 100, window_days: 30 }],
        risks: "r",
        validationCriteria: "v",
        expectedOutcomes: "more visits",
      }),
    );
    const r = await runStrategyStudio(db, { organizationId: org.id, productId: p.id });
    expect(r.created).toBe(1);
    const [s] = await db.select().from(strategies).where(eq(strategies.organizationId, org.id));
    expect(s.status).toBe("draft");
    expect(s.opportunityId).toBe(opp.id);
    expect(s.channels.map((c) => c.channel)).toEqual(["seo_article"]);
    expect(s.contentPlan).toHaveLength(1);
    expect(s.budgetMicros).toBe(0);
    expect(s.expectedOutcomes).toMatch(/^Estimate:/);
    expect(s.kpis[0].metric).toMatch(/estimate/);
    expect(s.risks).toMatch(/zero-budget/i);
    const [o] = await db.select().from(opportunities).where(eq(opportunities.id, opp.id));
    expect(o.status).toBe("planned");
  });

  it("does not use another organization's opportunity", async () => {
    const org = await makeOrg(db);
    const other = await makeOrg(db);
    const p = await makeProduct(db, org.id);
    const po = await makeProduct(db, other.id);
    const [foreign] = await db.insert(opportunities).values({ organizationId: other.id, productId: po.id, title: "F", dedupeKey: "d2" }).returning();
    const r = await runStrategyStudio(db, { organizationId: org.id, productId: p.id, opportunityId: foreign.id });
    expect(r.blocked).toBeTruthy();
    expect(runAI).not.toHaveBeenCalled();
  });
});
