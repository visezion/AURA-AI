import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { POLICY_CATEGORIES, campaigns, connectors, decisions, emailMessages, jobs, orgPolicies, organizations, posts, actions, type Organization } from "@/db/schema";
import { DEFAULT_POLICY, authorize, hardFloor, withinLimit } from "@/server/autonomy/authorize";
import { runCampaignReview } from "@/server/autonomy/campaigns";
import { classifyChannel, connectorMatrix, credentialsExpired } from "@/server/autonomy/connector-status";
import { NEEDS_APPROVAL, recordDecision, recordDecisionOnce } from "@/server/autonomy/decisions";
import { clearEmergencyStop, engageEmergencyStop } from "@/server/autonomy/emergency";
import { complete, claimNext, enqueue, heartbeat } from "@/server/jobs/queue";
import { evaluateEmail, evaluatePublish } from "@/server/policy";
import { createTestDb, makeOrg, makeProduct, makeUser } from "./db";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

const fresh = (o: Organization) => db.select().from(organizations).where(eq(organizations.id, o.id)).then((r) => r[0]!);

describe("authorize", () => {
  it("follows the default matrix at every level (hard rules aside)", async () => {
    for (let level = 1; level <= 5; level++) {
      const org = await makeOrg(db, { autonomyLevel: level, zeroBudget: false, mode: "autonomous" });
      for (const cat of POLICY_CATEGORIES) {
        const a = await authorize(db, org, cat);
        let expected = DEFAULT_POLICY[cat][level - 1]!;
        if (cat === "outreach_email" && level < 5 && expected === "allow") expected = "approval";
        expect(a.decision, `${cat} @ ${level}`).toBe(expected);
        expect(a.explanation.length).toBeGreaterThan(10);
      }
    }
  });

  it("denies everything but research under pause, and everything under emergency stop", async () => {
    const paused = await makeOrg(db, { autonomyLevel: 5, paused: true });
    expect((await authorize(db, paused, "research")).decision).toBe("allow");
    expect((await authorize(db, paused, "strategy_activation")).decision).toBe("deny");
    const stopped = await makeOrg(db, { autonomyLevel: 5, emergencyStop: true });
    expect((await authorize(db, stopped, "research")).decision).toBe("deny");
  });

  it("applies overrides but never loosens the hard rules", async () => {
    const org = await makeOrg(db, { autonomyLevel: 3, zeroBudget: true });
    await db.insert(orgPolicies).values([
      { organizationId: org.id, category: "social_publishing", decision: "deny" },
      { organizationId: org.id, category: "spending", decision: "allow" },
      { organizationId: org.id, category: "new_external_permission", decision: "allow" },
      { organizationId: org.id, category: "outreach_email", decision: "allow" },
      { organizationId: org.id, category: "asset_generation", decision: "approval" },
    ]);
    expect((await authorize(db, org, "social_publishing")).decision).toBe("deny");
    expect((await authorize(db, org, "asset_generation")).decision).toBe("approval");
    expect((await authorize(db, org, "spending")).decision).toBe("deny");
    expect((await authorize(db, org, "new_external_permission")).decision).toBe("approval");
    expect((await authorize(db, org, "outreach_email")).decision).toBe("approval");
    expect((await authorize(db, org, "asset_generation", { costMicros: 5 })).decision).toBe("deny");
    expect((await authorize(db, org, "campaign_pause", { costMicros: 5 })).decision).toBe("deny");
    expect(hardFloor(org, "spending")?.floor).toBe("deny");
    expect(hardFloor(org, "research")).toBeNull();
    const l5 = await makeOrg(db, { autonomyLevel: 5, zeroBudget: false });
    await db.insert(orgPolicies).values({ organizationId: l5.id, category: "outreach_email", decision: "allow" });
    expect((await authorize(db, l5, "outreach_email")).decision).toBe("allow");
  });

  it("enforces per-day limits from today's done decisions", async () => {
    const org = await makeOrg(db, { autonomyLevel: 5 });
    await db.insert(orgPolicies).values({ organizationId: org.id, category: "experiment_start", decision: "allow", limits: { perDay: 2 } });
    const base = { organizationId: org.id, actor: "autopilot", category: "experiment_start", action: "experiment.start", rationale: "r" };
    await recordDecision(db, { ...base, outcome: "done" });
    expect((await withinLimit(db, org, "experiment_start", { perDay: 2 })).ok).toBe(true);
    expect((await authorize(db, org, "experiment_start")).decision).toBe("allow");
    await recordDecision(db, { ...base, outcome: "done" });
    await recordDecision(db, { ...base, outcome: "blocked: x" }); // does not count
    const lim = await withinLimit(db, org, "experiment_start", { perDay: 2 });
    expect(lim).toMatchObject({ ok: false, used: 2, limit: 2 });
    const a = await authorize(db, org, "experiment_start");
    expect(a.decision).toBe("deny");
    expect(a.explanation).toMatch(/Daily limit/);
    expect((await withinLimit(db, org, "experiment_start", {})).ok).toBe(true);
  });

  it("recordDecisionOnce keeps one waiting row per subject", async () => {
    const org = await makeOrg(db);
    const d = { organizationId: org.id, actor: "autopilot", category: "campaign_pause", action: "campaign.pause", subjectType: "campaign", subjectId: 7, rationale: "r", outcome: NEEDS_APPROVAL };
    expect(await recordDecisionOnce(db, d)).toBe(true);
    expect(await recordDecisionOnce(db, d)).toBe(false);
    expect(await db.select().from(decisions).where(eq(decisions.organizationId, org.id))).toHaveLength(1);
  });
});

describe("campaign review", () => {
  const DAY = 86_400_000;
  async function scenario(level: number, opts: { measured: number; ownMetric: number; baseline: number }) {
    const org = await makeOrg(db, { autonomyLevel: level });
    const product = await makeProduct(db, org.id);
    const startDate = new Date(Date.now() - 30 * DAY).toISOString().slice(0, 10);
    const [c] = await db.insert(campaigns).values({ organizationId: org.id, productId: product.id, name: "C", status: "active", startDate }).returning();
    for (let i = 0; i < 6; i++) {
      await db.insert(posts).values({
        organizationId: org.id, productId: product.id, campaignId: c!.id, channel: "mastodon", body: `own ${i}`, status: "published",
        publishedAt: new Date(Date.now() - 10 * DAY), metrics: i < opts.measured ? { likes: opts.ownMetric } : null,
      });
    }
    for (let i = 0; i < opts.baseline; i++) {
      await db.insert(posts).values({
        organizationId: org.id, productId: product.id, channel: "mastodon", body: `base ${i}`, status: "published",
        publishedAt: new Date(Date.now() - 20 * DAY), metrics: { likes: 100 },
      });
    }
    return { org, product, campaign: c! };
  }
  const status = async (id: number) => (await db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!.status;

  it("pauses a clearly underperforming campaign when policy allows, and records why", async () => {
    const { org, product, campaign } = await scenario(3, { measured: 6, ownMetric: 5, baseline: 8 });
    const r = await runCampaignReview(db, { organizationId: org.id, productId: product.id });
    expect(r.created).toBe(1);
    expect(await status(campaign.id)).toBe("paused");
    const [d] = await db.select().from(decisions).where(eq(decisions.organizationId, org.id));
    expect(d).toMatchObject({ action: "campaign.pause", policyDecision: "allow", outcome: "done", actor: "orchestrator" });
  });

  it("asks for approval when policy says approval", async () => {
    const { org, product, campaign } = await scenario(2, { measured: 6, ownMetric: 5, baseline: 8 });
    await runCampaignReview(db, { organizationId: org.id, productId: product.id });
    await runCampaignReview(db, { organizationId: org.id, productId: product.id });
    expect(await status(campaign.id)).toBe("active");
    const rows = await db.select().from(decisions).where(and(eq(decisions.organizationId, org.id), eq(decisions.outcome, NEEDS_APPROVAL)));
    expect(rows).toHaveLength(1);
  });

  it("never pauses on missing or insufficient data, or on healthy results", async () => {
    for (const opts of [
      { measured: 3, ownMetric: 5, baseline: 8 }, // too few measured posts
      { measured: 6, ownMetric: 5, baseline: 2 }, // no baseline
      { measured: 0, ownMetric: 0, baseline: 8 }, // nothing collected
      { measured: 6, ownMetric: 60, baseline: 8 }, // fine
    ]) {
      const { org, product, campaign } = await scenario(5, opts);
      const r = await runCampaignReview(db, { organizationId: org.id, productId: product.id });
      expect(await status(campaign.id), JSON.stringify(opts)).toBe("active");
      expect(r.created).toBe(0);
      expect(await db.select().from(decisions).where(eq(decisions.organizationId, org.id))).toHaveLength(0);
    }
  });
});

describe("emergency stop", () => {
  it("cancels queued and running jobs, blocks approved actions, and makes every policy deny", async () => {
    const org = await makeOrg(db, { autonomyLevel: 5, mode: "autonomous", zeroBudget: false });
    const user = await makeUser(db, org.id, "owner");
    const o = org.id;
    const queuedIds = [
      await enqueue(db, "action.execute", { actionId: 1 }, { organizationId: o }),
      await enqueue(db, "publish.due", {}, { organizationId: o }),
      await enqueue(db, "intel.run", { task: "outreach" }, { organizationId: o }),
      await enqueue(db, "intel.run", { task: "market" }, { organizationId: o }),
    ];
    const other = await makeOrg(db);
    const otherJob = await enqueue(db, "action.execute", {}, { organizationId: other.id });
    await db.update(jobs).set({ runAt: new Date(Date.now() + 3_600_000) }).where(eq(jobs.id, otherJob!)); // keep the claimer away
    for (const id of queuedIds) await db.update(jobs).set({ priority: 5 }).where(eq(jobs.id, id!));
    const running = (await claimNext(db, "w-test"))!; // one of ours is now running
    expect(running.status).toBe("running");
    const [act] = await db.insert(actions).values({ organizationId: o, type: "publish_post", title: "t", payload: {}, status: "approved", decision: "allow", idempotencyKey: `k-${o}` }).returning();

    const report = await engageEmergencyStop(db, o, { userId: user.id });
    expect(report.cancelledQueued).toBe(3);
    expect(report.cancelledRunning).toBe(1);
    expect(report.externalCancelled).toBeGreaterThanOrEqual(3);

    const mine = await db.select().from(jobs).where(eq(jobs.organizationId, o));
    expect(mine.every((j) => j.status === "cancelled")).toBe(true);
    expect((await db.select().from(jobs).where(eq(jobs.id, otherJob!)))[0]!.status).toBe("queued");
    expect((await db.select().from(actions).where(eq(actions.id, act!.id)))[0]!.status).toBe("blocked");

    // The in-flight worker learns it was cancelled and its result is discarded.
    expect(await heartbeat(db, running, "w-test")).toBe(false);
    await complete(db, running, "w-test", { ok: true });
    expect((await db.select().from(jobs).where(eq(jobs.id, running.id)))[0]!.status).toBe("cancelled");

    const stopped = await fresh(org);
    expect(stopped.emergencyStop && stopped.paused).toBe(true);
    for (const cat of POLICY_CATEGORIES) expect((await authorize(db, stopped, cat)).decision).toBe("deny");
    const publish = evaluatePublish(stopped, {
      text: "Hello world", channel: "mastodon", connectorOperational: true, channelSupportsApi: true, recentTexts: [], postsToday: 0, dailyLimit: 5, unverifiedClaims: [], maxLength: 500,
    });
    expect(publish.decision).toBe("deny");
    const mail = evaluateEmail(stopped, { consent: true, leadStatus: "new", contactCount: 0, maxContacts: 3, lastContactedAt: null, minDaysBetween: 3, connectorOperational: true, hasUnsubscribeLink: true });
    expect(mail.decision).toBe("deny");
    expect((await db.select().from(decisions).where(and(eq(decisions.organizationId, o), eq(decisions.action, "emergency_stop.on")))).length).toBe(1);

    // Resuming clears the flag but re-queues nothing and stays paused.
    await clearEmergencyStop(db, o, user.id);
    const resumed = await fresh(org);
    expect(resumed.emergencyStop).toBe(false);
    expect(resumed.paused).toBe(true);
    expect((await db.select().from(jobs).where(and(eq(jobs.organizationId, o), eq(jobs.status, "queued")))).length).toBe(0);
  });
});

describe("connector status", () => {
  const now = new Date("2026-12-24T12:00:00Z");
  const row = (over: Partial<{ kind: "mastodon" | "smtp"; status: "operational" | "error" | "not_configured"; config: Record<string, string>; lastError: string | null }> = {}) => ({
    kind: "mastodon" as const, status: "operational" as const, config: {}, lastError: null, lastCheckAt: now, ...over,
  });
  const entry = { support: "supported" as const, kinds: ["mastodon" as const] };
  const recent = new Date(now.getTime() - 5 * 86_400_000);

  it("classifies honestly", () => {
    expect(classifyChannel({ support: "manual", kinds: [] }, [], null, now).state).toBe("draft only");
    expect(classifyChannel(entry, [], null, now).state).toBe("awaiting configuration");
    expect(classifyChannel(entry, [row()], null, now).state).toBe("tested");
    expect(classifyChannel(entry, [row()], new Date(now.getTime() - 40 * 86_400_000), now).state).toBe("tested");
    expect(classifyChannel(entry, [row()], recent, now).state).toBe("live");
    expect(classifyChannel(entry, [row({ status: "error", lastError: "HTTP 401 Unauthorized" })], recent, now).state).toBe("credentials expired");
    expect(classifyChannel(entry, [row({ config: { expiresAt: "2026-01-01T00:00:00Z" } })], recent, now).state).toBe("credentials expired");
    expect(classifyChannel(entry, [row({ status: "error", lastError: "timeout" })], null, now).state).toBe("needs attention");
    expect(classifyChannel({ support: "supported", kinds: [] }, [], null, now).state).toBe("unsupported");
    expect(credentialsExpired(row({ status: "error", lastError: "token revoked" }), now)).toBe(true);
  });

  it("uses real posts and emails as evidence", async () => {
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id);
    await db.insert(connectors).values([
      { organizationId: org.id, kind: "mastodon", name: "m", status: "operational" },
      { organizationId: org.id, kind: "bluesky", name: "b", status: "operational" },
    ]);
    await db.insert(posts).values({ organizationId: org.id, productId: product.id, channel: "mastodon", body: "x", status: "published", externalId: "1", publishedAt: new Date() });
    await db.insert(posts).values({ organizationId: org.id, productId: product.id, channel: "bluesky", body: "x", status: "simulated" });
    const m = new Map((await connectorMatrix(db, org.id)).map((x) => [x.channel, x.state]));
    expect(m.get("mastodon")).toBe("live");
    expect(m.get("bluesky")).toBe("tested");
    expect(m.get("linkedin")).toBe("awaiting configuration");
    expect(m.get("instagram")).toBe("awaiting configuration"); // Instagram is supported now (Reels from storage)
    expect(emailMessages).toBeDefined();
  });
});
