import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { conversions, experiments, knowledge, organizations, pages, posts, strategies, trackedLinks, trafficDaily } from "@/db/schema";

const m = vi.hoisted(() => ({ runAI: vi.fn() }));
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => m.runAI(...a) }));

import { assignAndMeasure, computeBaseline, createExperimentRecord, recommendExperiment, reviewExperiment, runExperimentReview } from "@/server/agents/experiments";
import { growthContext } from "@/server/intel/context";
import { strategyProgress } from "@/server/kpi";
import { compareVariants, normalCdf, regIncBeta, tTwoSidedP, twoProportionZTest, welchTTest } from "@/server/stats";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());
beforeEach(() => {
  m.runAI.mockReset();
  m.runAI.mockResolvedValue({ ok: false, reason: "not_configured", message: "No AI model is set up", costMicros: 0 });
});

const DAY = 86_400_000;
const ago = (d: number) => new Date(Date.now() - d * DAY);
const aiOk = (data: unknown) => ({ ok: true, data, text: "", model: "m", provider: "p", costMicros: 3 });
const aiOff = { ok: false, reason: "not_configured", message: "No AI model is set up", costMicros: 0 };

async function setup(level: number) {
  const org = await makeOrg(db, { autonomyLevel: level });
  const product = await makeProduct(db, org.id);
  return { orgId: org.id, productId: product.id };
}

async function addPosts(orgId: number, productId: number, angle: string, values: (number | null)[], opts: { channel?: "x" | "mastodon"; daysAgo?: number } = {}) {
  const ids: number[] = [];
  for (const v of values) {
    const [p] = await db
      .insert(posts)
      .values({
        organizationId: orgId,
        productId,
        channel: opts.channel ?? "x",
        body: `post ${angle} ${v}`,
        status: "published",
        angle,
        publishedAt: ago(opts.daysAgo ?? 10),
        metrics: v === null ? null : { likes: v },
      })
      .returning({ id: posts.id });
    ids.push(p!.id);
  }
  return ids;
}

async function addExperiment(orgId: number, productId: number, over: Partial<typeof experiments.$inferInsert> = {}) {
  const [e] = await db
    .insert(experiments)
    .values({
      organizationId: orgId,
      productId,
      hypothesis: "Question posts beat statements",
      metric: "engagement",
      variants: [
        { key: "question", description: "Question angle", filter: { angle: "question" } },
        { key: "statement", description: "Statement angle", filter: { angle: "statement" } },
      ] as never,
      minSamplePerVariant: 5,
      startAt: ago(20),
      endAt: ago(1),
      status: "running",
      ...over,
    })
    .returning();
  return e!;
}

describe("stats", () => {
  // Reference p-values were computed independently in Python (not with this code): the Student-t pdf
  // c * (1 + x^2/df)^(-(df+1)/2), c = Gamma((df+1)/2) / (Gamma(df/2) * sqrt(df*pi)), numerically integrated
  // (trapezoid, 600k steps) over the two tails |x| >= |t|, with Welch's t and Welch-Satterthwaite df.
  it("Welch t-test: a = [12,15,14,16,13], b = [8,9,11,10,7] -> t = 5, df = 8, p = 0.0010528", () => {
    const r = welchTTest([12, 15, 14, 16, 13], [8, 9, 11, 10, 7])!;
    expect(r.statistic).toBeCloseTo(5, 10);
    expect(r.df).toBeCloseTo(8, 6);
    expect(r.pValue).toBeCloseTo(0.0010528, 5);
  });

  it("Welch t-test: unequal means with unequal variances -> t = -0.83045, df = 9.98812, p = 0.425688", () => {
    const r = welchTTest([10, 12, 11, 13, 12, 14], [11, 13, 12, 15, 12, 13])!;
    expect(r.statistic).toBeCloseTo(-0.8304548, 6);
    expect(r.df).toBeCloseTo(9.988124, 5);
    expect(r.pValue).toBeCloseTo(0.4256875, 4);
  });

  it("Welch t-test: identical means -> p = 1; the classic critical value t = 2.306, df = 8 gives p = 0.05", () => {
    expect(welchTTest([5, 6, 7, 8, 9], [5, 7, 6, 9, 8])!.pValue).toBeCloseTo(1, 10);
    // Student-t table: two-sided 5% critical value for 8 degrees of freedom is 2.306004.
    expect(tTwoSidedP(2.306004, 8)).toBeCloseTo(0.05, 5);
  });

  it("needs two values per group", () => {
    expect(welchTTest([1], [1, 2])).toBeNull();
  });

  it("incomplete beta matches closed forms", () => {
    expect(regIncBeta(0.5, 2, 2)).toBeCloseTo(0.5, 12); // symmetric
    expect(regIncBeta(0.3, 1, 1)).toBeCloseTo(0.3, 12); // uniform
    expect(regIncBeta(0.25, 2, 1)).toBeCloseTo(0.0625, 12); // I_x(2,1) = x^2
  });

  it("normal CDF and two-proportion z-test", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 6);
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 4);
    // 30/100 vs 45/100: pooled .375, se = sqrt(.375 * .625 * 2/100), z = -2.19089, p = erfc(|z| / sqrt(2)) = 0.0284597 (Python math.erfc)
    const r = twoProportionZTest(30, 100, 45, 100)!;
    expect(r.statistic).toBeCloseTo(-2.19089, 4);
    expect(r.pValue).toBeCloseTo(0.0284597, 5);
    expect(twoProportionZTest(5, 4, 1, 4)).toBeNull();
  });

  it("compareVariants: insufficient data when either variant is below the minimum", () => {
    const r = compareVariants({ a: [1, 2, 3, 4], b: [10, 20, 30, 40, 50, 60, 70], minSample: 5 });
    expect(r.status).toBe("insufficient_data");
    expect(r.pValue).toBeUndefined();
    expect(r.explanation).toMatch(/insufficient/i);
  });

  it("compareVariants: significant only below p = 0.05", () => {
    const r = compareVariants({ a: [20, 22, 19, 25, 21, 24], b: [10, 12, 11, 9, 13, 12], minSample: 5 });
    expect(r.status).toBe("significant");
    expect(r.pValue!).toBeLessThan(0.001); // independent value: p = 8.25e-6
    expect(r.liftPct!).toBeGreaterThan(0);
  });

  it("compareVariants never rounds an almost significant result up", () => {
    // a = [8..13], b = [5.7, 6.7, ..., 10.7]: t = 2.12939, df = 10, p = 0.059083 (independent integration).
    const r = compareVariants({ a: [8, 9, 10, 11, 12, 13], b: [5.7, 6.7, 7.7, 8.7, 9.7, 10.7], minSample: 5 });
    expect(r.pValue!).toBeCloseTo(0.059083, 4);
    expect(r.status).toBe("no_significant_difference");
  });
});

describe("assignment by filter", () => {
  it("assigns posts in the window to variants, ignores unmeasured and out-of-window posts, drops posts matching both", async () => {
    const { orgId, productId } = await setup(4);
    const q = await addPosts(orgId, productId, "question", [5, 6, null]);
    const s = await addPosts(orgId, productId, "statement", [1, 2]);
    const old = await addPosts(orgId, productId, "question", [100], { daysAgo: 40 });
    const [both] = await db
      .insert(posts)
      .values({ organizationId: orgId, productId, channel: "mastodon", body: "both", status: "published", angle: "question", publishedAt: ago(5), metrics: { likes: 50 } })
      .returning({ id: posts.id });
    const exp = await addExperiment(orgId, productId, {
      variants: [
        { key: "q", description: "", filter: { angle: "question" } },
        { key: "any-x-or-question", description: "", filter: { channel: "mastodon" } },
      ] as never,
    });
    const r = await assignAndMeasure(db, exp);
    expect(r.ambiguous).toBe(1); // the mastodon question post matches both
    expect((r.variants[0] as { postIds: number[] }).postIds.sort()).toEqual([...q].sort()); // old post and ambiguous post excluded
    expect(r.samples[0]!.sort()).toEqual([5, 6]); // the post with no collected metrics does not count
    expect(r.samples[1]).toEqual([]);
    expect(old[0]).toBeDefined();
    expect(s.length).toBe(2);
    expect(both!.id).toBeGreaterThan(0);
  });

  it("measures clicks and conversions only for posts with a tracked link", async () => {
    const { orgId, productId } = await setup(4);
    const withLink = await addPosts(orgId, productId, "question", [null, null]);
    const noLink = await addPosts(orgId, productId, "statement", [null]);
    await db.insert(trackedLinks).values([
      { code: `c${withLink[0]}x${Date.now()}`, organizationId: orgId, productId, postId: withLink[0]!, targetUrl: "https://e.com", clicks: 7 },
      { code: `c${withLink[1]}y${Date.now()}`, organizationId: orgId, productId, postId: withLink[1]!, targetUrl: "https://e.com", clicks: 3 },
    ]);
    await db.insert(conversions).values({ organizationId: orgId, productId, kind: "signup", source: "manual", postId: withLink[0]! });
    const variants = [
      { key: "link", description: "", filter: { hasLink: true } },
      { key: "nolink", description: "", filter: { hasLink: false } },
    ] as never;
    const clicks = await assignAndMeasure(db, await addExperiment(orgId, productId, { metric: "clicks", variants }));
    expect(clicks.samples[0]!.sort()).toEqual([3, 7]);
    expect(clicks.samples[1]).toEqual([]); // no link -> clicks not measurable, not zero
    const conv = await assignAndMeasure(db, await addExperiment(orgId, productId, { metric: "conversions", variants }));
    expect(conv.samples[0]!.sort()).toEqual([0, 1]);
    expect(noLink.length).toBe(1);
  });
});

describe("runExperimentReview", () => {
  it("concludes a significant experiment, stores the result and adds a verified lesson", async () => {
    const { orgId, productId } = await setup(4);
    await addPosts(orgId, productId, "question", [20, 22, 19, 25, 21, 24]);
    await addPosts(orgId, productId, "statement", [10, 12, 11, 9, 13, 12]);
    const exp = await addExperiment(orgId, productId);
    m.runAI.mockResolvedValue(aiOff);
    const r = await runExperimentReview(db, { organizationId: orgId, productId });
    const [row] = await db.select().from(experiments).where(eq(experiments.id, exp.id));
    expect(row!.status).toBe("concluded");
    expect((row!.result as { pValue: number }).pValue).toBeLessThan(0.05);
    expect(row!.decision).toMatch(/question/);
    expect(row!.decision).toMatch(/this test only/);
    const lessons = await db.select().from(knowledge).where(and(eq(knowledge.organizationId, orgId), eq(knowledge.kind, "lesson")));
    expect(lessons).toHaveLength(1);
    expect(lessons[0]!.status).toBe("verified");
    expect(lessons[0]!.content).toMatch(/p=/);
    expect(r.summary).toMatch(/1 concluded/);
    const ctx = await growthContext(db, orgId, productId);
    expect(ctx).toMatch(/Lessons from concluded experiments/);
  });

  it("marks an experiment inconclusive (no lesson) when the data does not separate the variants", async () => {
    const { orgId, productId } = await setup(4);
    await addPosts(orgId, productId, "question", [10, 12, 11, 13, 12, 14]);
    await addPosts(orgId, productId, "statement", [11, 13, 12, 15, 12, 13]);
    const exp = await addExperiment(orgId, productId);
    await runExperimentReview(db, { organizationId: orgId, productId });
    const [row] = await db.select().from(experiments).where(eq(experiments.id, exp.id));
    expect(row!.status).toBe("inconclusive");
    expect(row!.decision).toMatch(/no significant difference/i);
    expect(await db.select().from(knowledge).where(eq(knowledge.organizationId, orgId))).toHaveLength(0);
  });

  it("is inconclusive with insufficient data and says so", async () => {
    const { orgId, productId } = await setup(4);
    await addPosts(orgId, productId, "question", [50, 60]);
    await addPosts(orgId, productId, "statement", [1, 2]);
    const exp = await addExperiment(orgId, productId);
    await runExperimentReview(db, { organizationId: orgId, productId });
    const [row] = await db.select().from(experiments).where(eq(experiments.id, exp.id));
    expect(row!.status).toBe("inconclusive");
    expect((row!.result as { status: string }).status).toBe("insufficient_data");
    expect(row!.decision).toMatch(/not enough measured posts/);
    expect(row!.decision).not.toMatch(/higher/);
  });

  it("keeps an experiment running (interim result) until its end date", async () => {
    const { orgId, productId } = await setup(4);
    await addPosts(orgId, productId, "question", [20, 22, 19, 25, 21, 24]);
    await addPosts(orgId, productId, "statement", [10, 12, 11, 9, 13, 12]);
    const exp = await addExperiment(orgId, productId, { endAt: new Date(Date.now() + 5 * DAY) });
    await runExperimentReview(db, { organizationId: orgId, productId });
    const [row] = await db.select().from(experiments).where(eq(experiments.id, exp.id));
    expect(row!.status).toBe("running");
    expect((row!.result as { final: boolean }).final).toBe(false);
    expect(await db.select().from(knowledge).where(eq(knowledge.organizationId, orgId))).toHaveLength(0);
    expect(await growthContext(db, orgId, productId)).toMatch(/plan enough posts for EACH variant/);
  });

  it("designs nothing below autonomy level 4 and says so, but still reviews", async () => {
    const { orgId, productId } = await setup(3);
    await db.insert(strategies).values({ organizationId: orgId, productId, title: "S", status: "active" });
    const r = await runExperimentReview(db, { organizationId: orgId, productId });
    expect(m.runAI).not.toHaveBeenCalled();
    expect(r.summary).toMatch(/level 4/);
    expect(await db.select().from(experiments).where(eq(experiments.organizationId, orgId))).toHaveLength(0);
  });

  it("at level 4 with an active strategy proposes one planned experiment, once", async () => {
    const { orgId, productId } = await setup(4);
    await db.insert(strategies).values({ organizationId: orgId, productId, title: "S", status: "active" });
    m.runAI.mockResolvedValue(
      aiOk({
        hypothesis: "Posts with a question angle get more engagement",
        metric: "engagement",
        variants: [
          { key: "question", description: "Ask a question", filter: { angle: "question" } },
          { key: "statement", description: "Make a statement", filter: { angle: "statement" } },
        ],
        durationDays: 21,
        minSamplePerVariant: 6,
      }),
    );
    const r = await runExperimentReview(db, { organizationId: orgId, productId });
    expect(r.created).toBe(1);
    const rows = await db.select().from(experiments).where(eq(experiments.organizationId, orgId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("planned");
    expect(rows[0]!.startAt).toBeNull();
    expect((rows[0]!.result as { plan: { durationDays: number } }).plan.durationDays).toBe(21);
    const again = await runExperimentReview(db, { organizationId: orgId, productId });
    expect(again.created).toBe(0);
    expect(m.runAI).toHaveBeenCalledTimes(1);
  });

  it("rejects a proposal whose variants are identical and designs nothing without data", async () => {
    const { orgId, productId } = await setup(4);
    const r0 = await runExperimentReview(db, { organizationId: orgId, productId });
    expect(r0.summary).toMatch(/approved strategy or at least 10 published posts/);
    await db.insert(strategies).values({ organizationId: orgId, productId, title: "S", status: "approved" });
    const same = { key: "a", description: "x", filter: { angle: "question" } };
    m.runAI.mockResolvedValue(aiOk({ hypothesis: "Same vs same", metric: "engagement", variants: [same, { ...same, key: "b" }], durationDays: 14, minSamplePerVariant: 5 }));
    const r = await runExperimentReview(db, { organizationId: orgId, productId });
    expect(r.created).toBe(0);
    expect(r.summary).toMatch(/discarded/);
  });

  it("skips design without AI and does not touch another organisation's experiments", async () => {
    const a = await setup(4);
    const b = await setup(4);
    await db.insert(strategies).values({ organizationId: a.orgId, productId: a.productId, title: "S", status: "active" });
    const foreign = await addExperiment(b.orgId, b.productId);
    m.runAI.mockResolvedValue(aiOff);
    const r = await runExperimentReview(db, { organizationId: a.orgId, productId: a.productId });
    expect(r.created).toBe(0);
    expect(r.summary).toMatch(/No experiment designed/);
    const [row] = await db.select().from(experiments).where(eq(experiments.id, foreign.id));
    expect(row!.status).toBe("running");
    void organizations;
  });
});

describe("strategyProgress", () => {
  it("reports real values, and 'not measurable' for unknown metrics", async () => {
    const { orgId, productId } = await setup(4);
    const [st] = await db
      .insert(strategies)
      .values({
        organizationId: orgId,
        productId,
        title: "Grow",
        status: "active",
        updatedAt: ago(10),
        kpis: [
          { metric: "Link Clicks", target: 100, window_days: 30 },
          { metric: "published posts", target: 2, window_days: 10 },
          { metric: "Brand sentiment", target: 80, window_days: 30 },
          { metric: "Revenue", target: 1000, window_days: 30 },
        ],
      })
      .returning();
    const ids = await addPosts(orgId, productId, "question", [1, 2, 3], { daysAgo: 5 });
    await db.insert(trackedLinks).values({ code: `k${Date.now()}`, organizationId: orgId, productId, postId: ids[0]!, targetUrl: "https://e.com", clicks: 9 });
    await db.insert(conversions).values({ organizationId: orgId, productId, kind: "purchase", source: "manual", valueMicros: 25_000_000, occurredAt: ago(2) });
    const p = await strategyProgress(db, orgId, st!.id);
    const by = Object.fromEntries(p.map((k) => [k.metric, k]));
    expect(by["Link Clicks"]!.actual).toBe(9);
    expect(by["Link Clicks"]!.onTrack).toBe(false); // 9 of 100 after 10 of 30 days (pace 33.3)
    expect(by["published posts"]!.actual).toBe(3);
    expect(by["published posts"]!.onTrack).toBe(true);
    expect(by["Brand sentiment"]!.actual).toBeNull();
    expect(by["Brand sentiment"]!.onTrack).toBeNull();
    expect(by["Brand sentiment"]!.note).toMatch(/not measurable/i);
    expect(by["Revenue"]!.actual).toBe(25);
    expect(await strategyProgress(db, orgId + 999, st!.id)).toEqual([]);
  });

  it("does not measure a strategy that has not been activated", async () => {
    const { orgId, productId } = await setup(4);
    const [st] = await db.insert(strategies).values({ organizationId: orgId, productId, title: "Draft", status: "draft", kpis: [{ metric: "clicks", target: 10, window_days: 14 }] }).returning();
    const [k] = await strategyProgress(db, orgId, st!.id);
    expect(k!.actual).toBeNull();
    expect(k!.note).toMatch(/not started/i);
  });
});


describe("experiment kinds, baseline and recommendation", () => {
  const landingBlocks = [
    { type: "hero", headline: "Old headline", subheadline: "Old sub" },
    { type: "features", items: ["a"] },
    { type: "cta", label: "Sign up" },
  ];
  async function publishedLanding(orgId: number, productId: number) {
    const [pg] = await db
      .insert(pages)
      .values({ organizationId: orgId, productId, kind: "landing", slug: "home", title: "Home", blocks: landingBlocks, status: "published", publishedAt: ago(30), publishedUrl: "https://x/p/home" })
      .returning();
    return pg!;
  }

  it("creates an unpublished, unverified landing variant and a measured baseline", async () => {
    const { orgId, productId } = await setup(4);
    const control = await publishedLanding(orgId, productId);
    await db.insert(trafficDaily).values({ organizationId: orgId, productId, day: ago(3).toISOString().slice(0, 10), path: "/home", pageId: control.id, visits: 100 });
    for (let i = 0; i < 10; i++) await db.insert(conversions).values({ organizationId: orgId, productId, kind: "signup", source: "api", externalId: `s${i}`, pageId: control.id, occurredAt: ago(3) });
    m.runAI.mockResolvedValue(aiOk({ blocks: [{ index: 0, fields: { headline: "New headline", bogus: "ignored" } }, { index: 2, fields: { label: "Start free" } }] }));
    const res = await createExperimentRecord(db, { organizationId: orgId, productId, kind: "landing", hypothesis: "A clearer headline lifts sign-ups" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const [exp] = await db.select().from(experiments).where(eq(experiments.id, res.id));
    expect(exp!.status).toBe("planned");
    expect(exp!.kind).toBe("landing");
    expect(exp!.metric).toBe("signup_rate");
    expect(exp!.budgetMicros).toBe(0);
    expect(exp!.successCriteria).toContain("p < 0.05");
    expect(exp!.baseline).toMatchObject({ available: true, value: 0.1, n: 100 });
    const [variant] = await db.select().from(pages).where(eq(pages.id, res.variantPageId!));
    expect(variant!.status).toBe("review");
    expect(variant!.verification).toBeNull();
    expect(variant!.publishedAt).toBeNull();
    expect(variant!.publishedUrl).toBe("");
    expect(variant!.experimentId).toBe(exp!.id);
    expect(variant!.variantKey).not.toBe("");
    expect(variant!.slug).toBe(control.slug);
    expect(variant!.blocks[0]).toMatchObject({ type: "hero", headline: "New headline", subheadline: "Old sub" });
    expect(variant!.blocks[0]).not.toHaveProperty("bogus");
    expect(variant!.blocks[1]).toEqual(landingBlocks[1]);
    expect(variant!.blocks[2]).toMatchObject({ label: "Start free" });
    const [ctrl] = await db.select().from(pages).where(eq(pages.id, control.id));
    expect(ctrl!.status).toBe("published");
  });

  it("creates nothing when no landing page is published or the AI fails", async () => {
    const { orgId, productId } = await setup(4);
    expect((await createExperimentRecord(db, { organizationId: orgId, productId, kind: "cta", hypothesis: "A bolder call to action" })).ok).toBe(false);
    await publishedLanding(orgId, productId);
    m.runAI.mockResolvedValue(aiOff);
    const r = await createExperimentRecord(db, { organizationId: orgId, productId, kind: "cta", hypothesis: "A bolder call to action" });
    expect(r.ok).toBe(false);
    expect(await db.select().from(experiments).where(eq(experiments.productId, productId))).toHaveLength(0);
    expect(await db.select().from(pages).where(eq(pages.productId, productId))).toHaveLength(1);
  });

  it("refuses budgets in zero-budget mode and reports missing baselines honestly", async () => {
    const { orgId, productId } = await setup(4);
    const bad = await createExperimentRecord(db, {
      organizationId: orgId,
      productId,
      kind: "channel",
      hypothesis: "Mastodon beats X for clicks",
      budgetMicros: 5_000_000,
      variants: [{ key: "A", description: "", filter: { channel: "x" } }, { key: "B", description: "", filter: { channel: "mastodon" } }],
    });
    expect(bad.ok).toBe(false);
    const good = await createExperimentRecord(db, {
      organizationId: orgId,
      productId,
      kind: "channel",
      hypothesis: "Mastodon beats X for clicks",
      metric: "clicks",
      variants: [{ key: "A", description: "", filter: { channel: "x" } }, { key: "B", description: "", filter: { channel: "mastodon" } }],
    });
    expect(good.ok).toBe(true);
    if (!good.ok) return;
    const [exp] = await db.select().from(experiments).where(eq(experiments.id, good.id));
    expect(exp!.baseline).toMatchObject({ available: false, reason: "no baseline: not enough data" });
    await db.update(organizations).set({ zeroBudget: false }).where(eq(organizations.id, orgId));
    const paid = await createExperimentRecord(db, { organizationId: orgId, productId, kind: "outreach", hypothesis: "Short subject lines get replies", budgetMicros: 1_000_000, variants: [{ key: "A", description: "", subject: "Quick" }, { key: "B", description: "", subject: "Hello" }] });
    expect(paid.ok).toBe(true);
    expect((await computeBaseline(db, { organizationId: orgId, productId, kind: "outreach", metric: "reply_rate" })).available).toBe(false);
  });

  it("recommends stop, continue or modify and never calls success without significance", () => {
    const base = { meanA: 0.1, meanB: 0.1, nA: 200, nB: 200, over: false, elapsedFraction: 0.3, rate: true };
    expect(recommendExperiment({ ...base, status: "insufficient_data", nA: 0, nB: 0, elapsedFraction: 0.6 }).recommendation).toBe("stop");
    expect(recommendExperiment({ ...base, status: "insufficient_data", nA: 0, nB: 0, elapsedFraction: 0.2 }).recommendation).toBe("continue");
    expect(recommendExperiment({ ...base, status: "insufficient_data", nA: 10, nB: 12 }).recommendation).toBe("continue");
    expect(recommendExperiment({ ...base, status: "no_significant_difference" }).recommendation).toBe("continue");
    expect(recommendExperiment({ ...base, status: "no_significant_difference", over: true, elapsedFraction: 1 }).recommendation).toBe("modify");
    const loser = recommendExperiment({ ...base, status: "significant", meanB: 0.05 });
    expect(loser.recommendation).toBe("stop");
    expect(loser.evidence).toContain("significantly worse");
    expect(recommendExperiment({ ...base, status: "significant", meanB: 0.2 }).evidence).toContain("significantly better");
  });

  it("measures landing variants by page and concludes only with significance after the period", async () => {
    const { orgId, productId } = await setup(4);
    const control = await publishedLanding(orgId, productId);
    const [variant] = await db.insert(pages).values({ organizationId: orgId, productId, kind: "landing", slug: "home", title: "Home", variantKey: "exp9-b", blocks: [], status: "published" }).returning();
    const [exp] = await db
      .insert(experiments)
      .values({
        organizationId: orgId,
        productId,
        hypothesis: "Variant B converts better",
        metric: "signup_rate",
        kind: "landing",
        minSamplePerVariant: 100,
        variants: [{ key: "A", description: "", pageId: control.id }, { key: "B", description: "", pageId: variant!.id }] as never,
        status: "running",
        startAt: ago(10),
        endAt: ago(1),
      })
      .returning();
    const day = ago(5).toISOString().slice(0, 10);
    await db.insert(trafficDaily).values([
      { organizationId: orgId, productId, day, path: "/home", pageId: control.id, visits: 500 },
      { organizationId: orgId, productId, day, path: "/home", pageId: variant!.id, variantKey: "exp9-b", visits: 500 },
    ]);
    const sign = async (pageId: number, n: number, tag: string) => {
      for (let i = 0; i < n; i++) await db.insert(conversions).values({ organizationId: orgId, productId, kind: "signup", source: "api", externalId: `${tag}${i}`, pageId, note: `variant:${tag}`, occurredAt: ago(5) });
    };
    await sign(control.id, 20, "A");
    await sign(variant!.id, 45, "B");
    const out = await reviewExperiment(db, exp!, null);
    expect(out!.status).toBe("concluded");
    expect(out!.comparison.status).toBe("significant");
    expect(out!.recommendation.recommendation).toBe("stop");
    const [row] = await db.select().from(experiments).where(eq(experiments.id, exp!.id));
    expect(row!.recommendation).toBe("stop");
    expect((row!.result as { recommendationEvidence: string }).recommendationEvidence).toContain("significantly better");

    // same experiment with near-identical rates stays inconclusive
    const [exp2] = await db.insert(experiments).values({ organizationId: orgId, productId, hypothesis: "Variant B converts better again", metric: "signup_rate", kind: "landing", minSamplePerVariant: 100, variants: exp!.variants, status: "running", startAt: ago(10), endAt: ago(1) }).returning();
    await db.delete(conversions).where(eq(conversions.organizationId, orgId));
    await sign(control.id, 30, "A");
    await sign(variant!.id, 31, "B");
    const out2 = await reviewExperiment(db, exp2!, null);
    expect(out2!.status).toBe("inconclusive");
    expect(out2!.recommendation.recommendation).toBe("modify");
  });
});
