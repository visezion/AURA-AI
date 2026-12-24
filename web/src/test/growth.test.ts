import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { evidence, findings, keywords, listingTargets, type Product } from "@/db/schema";
import { saveEvidence } from "@/server/research/store";
import { createTestDb, makeOrg, makeProduct } from "./db";

vi.mock("@/server/ai/gateway", () => ({ runAI: vi.fn() }));
vi.mock("@/server/research/collect", () => ({ collectEvidence: vi.fn() }));
vi.mock("@/server/research/http", () => ({ researchFetchJson: vi.fn() }));

import { runAI } from "@/server/ai/gateway";
import { collectEvidence } from "@/server/research/collect";
import { researchFetchJson } from "@/server/research/http";
import { runCommunityScout, runDirectoryScout, runSeoResearch } from "@/server/agents/growth";

const ai = vi.mocked(runAI);
const collect = vi.mocked(collectEvidence);
const fetchJson = vi.mocked(researchFetchJson);

let db: Db;
let close: () => Promise<void>;
let orgId: number;
let product: Product;

const okAi = (data: unknown) => ({ ok: true as const, data, text: "", model: "m", provider: "p", costMicros: 5 });
const noAi = { ok: false as const, reason: "not_configured" as const, message: "none", costMicros: 0 };
const days = (n: number) => new Date(Date.now() - n * 86_400_000);

async function ev(url: string, title: string, over: { publishedAt?: Date | null; signals?: Record<string, number>; source?: "stackexchange" | "hackernews" | "github"; org?: number } = {}) {
  const [row] = await saveEvidence(db, {
    organizationId: over.org ?? orgId,
    productId: null,
    query: "q",
    items: [{ source: over.source ?? "stackexchange", url, title, excerpt: `${title} body text`, publishedAt: over.publishedAt === undefined ? days(5) : over.publishedAt, signals: over.signals ?? {} }],
  });
  return row;
}

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => close());
beforeEach(async () => {
  vi.resetAllMocks();
  const org = await makeOrg(db);
  orgId = org.id;
  product = await makeProduct(db, orgId, { name: "Pingly", tagline: "Uptime monitoring for small teams", description: "Pingly watches your websites and alerts you when they go down.", audience: "small teams", url: "https://pingly.example" });
});

describe("runSeoResearch", () => {
  it("drops keywords without valid evidence and counts only observed signals", async () => {
    const e1 = await ev("https://se.example/q/1", "How to monitor website uptime", { signals: { view_count: 1000, score: 9 } });
    const e2 = await ev("https://hn.example/1", "Show HN: uptime tool", { source: "hackernews", signals: { points: 120 } });
    const foreign = await makeOrg(db);
    const other = await ev("https://se.example/q/foreign", "Foreign question", { org: foreign.id });
    collect.mockResolvedValue({ evidence: [e1, e2], errors: [], skipped: [] });
    ai.mockResolvedValueOnce(
      okAi({
        keywords: [
          { keyword: "website uptime monitoring", intent: "commercial", evidenceIds: [e1.id, `E${e2.id}`] },
          { keyword: "invented keyword", intent: "informational", evidenceIds: [] },
          { keyword: "bogus id keyword", intent: "informational", evidenceIds: [999999] },
          { keyword: "other org keyword", intent: "informational", evidenceIds: [other.id] },
        ],
      }),
    ).mockResolvedValueOnce(
      okAi({ briefs: [{ keyword: "website uptime monitoring", title: "Monitor uptime", outline: ["Why"], questions: [{ question: "How do I monitor uptime?", evidenceId: e1.id }, { question: "Fake?", evidenceId: 424242 }], cta: "Try Pingly" }] }),
    );
    const res = await runSeoResearch(db, { organizationId: orgId, productId: product.id });
    expect(res.blocked).toBeUndefined();
    const rows = await db.select().from(keywords).where(eq(keywords.productId, product.id));
    expect(rows.map((r) => r.keyword)).toEqual(["website uptime monitoring"]);
    expect(rows[0].signals).toEqual({ matching_items: 2, stackexchange_views: 1000, stackexchange_score: 9, hackernews_points: 120 });
    expect(rows[0].score).toBeGreaterThan(0);
    const briefs = await db.select().from(findings).where(and(eq(findings.organizationId, orgId), eq(findings.category, "keyword")));
    expect(briefs).toHaveLength(1);
    expect(briefs[0].claimType).toBe("inference");
    expect(briefs[0].recommendedAction).toContain("https://se.example/q/1");
    expect(briefs[0].recommendedAction).not.toContain("Fake?");
  });

  it("is blocked and invents nothing when AI is unavailable", async () => {
    const e1 = await ev("https://se.example/q/2", "Some question");
    collect.mockResolvedValue({ evidence: [e1], errors: [], skipped: [] });
    ai.mockResolvedValue(noAi);
    const res = await runSeoResearch(db, { organizationId: orgId, productId: product.id });
    expect(res.blocked).toBeTruthy();
    expect(res.created).toBe(0);
    expect(await db.select().from(keywords).where(eq(keywords.productId, product.id))).toHaveLength(0);
  });
});

describe("runDirectoryScout", () => {
  it("prepares drafts from product facts only and never auto-submits", async () => {
    fetchJson.mockResolvedValue({
      items: [
        { full_name: "someone/awesome-monitoring", html_url: "https://github.com/someone/awesome-monitoring", description: "x", stargazers_count: 5000 },
        { full_name: "someone/not-a-list", html_url: "https://github.com/someone/not-a-list", description: "x", stargazers_count: 9000 },
        { full_name: "someone/awesome-old", html_url: "https://github.com/someone/awesome-old", description: "x", stargazers_count: 900, archived: true },
      ],
    });
    const res = await runDirectoryScout(db, { organizationId: orgId, productId: product.id });
    expect(res.usedAi).toBe(false);
    const rows = await db.select().from(listingTargets).where(eq(listingTargets.productId, product.id));
    expect(rows.every((r) => r.status === "ready")).toBe(true);
    expect(rows.some((r) => r.url === "https://github.com/someone/awesome-monitoring" && r.kind === "awesome_list")).toBe(true);
    expect(rows.some((r) => /not-a-list|awesome-old/.test(r.url))).toBe(false);
    const dir = rows.find((r) => r.name === "SaaSHub")!;
    expect(dir.draft).toBe(
      ["Name: Pingly", "Tagline: Uptime monitoring for small teams", "Description: Pingly watches your websites and alerts you when they go down.", "Website: https://pingly.example"].join("\n"),
    );
    expect(rows.find((r) => r.name === "Startup Stash")!.cost).toBe("paid");
    // A person's decision survives a re-run.
    await db.update(listingTargets).set({ status: "submitted" }).where(eq(listingTargets.id, dir.id));
    await runDirectoryScout(db, { organizationId: orgId, productId: product.id });
    const [again] = await db.select().from(listingTargets).where(eq(listingTargets.id, dir.id));
    expect(again.status).toBe("submitted");
  });
});

describe("runCommunityScout", () => {
  const reply = (n = "Pingly") => `You can check your site from outside with a simple HTTP check on a schedule. I make ${n}, which does this.`;

  it("caps at 8, skips old discussions, and does not suggest the same discussion twice", async () => {
    const list = [];
    for (let i = 0; i < 12; i++) list.push(await ev(`https://se.example/c/${i}`, `How do I get alerts when my website goes down ${i}`));
    const old = await ev("https://se.example/c/old", "How do I monitor my old website uptime", { publishedAt: days(400) });
    collect.mockResolvedValue({ evidence: [...list, old], errors: [], skipped: [] });
    const judge = (items: { id: number }[]) => okAi({ judgements: items.map((e) => ({ evidenceId: e.id, relevant: true, relevance: 85, reason: "asks for uptime alerts", reply: reply() })) });
    ai.mockResolvedValueOnce(judge([...list, old]));
    const res = await runCommunityScout(db, { organizationId: orgId, productId: product.id });
    expect(res.created).toBe(8);
    let rows = await db.select().from(findings).where(and(eq(findings.organizationId, orgId), eq(findings.category, "community")));
    expect(rows).toHaveLength(8);
    expect(rows.some((r) => r.sourceUrl.endsWith("/old"))).toBe(false);
    expect(rows[0].recommendedAction).toContain("I make Pingly");
    expect(rows[0].detail).toMatch(/Etiquette: Stack Exchange/);
    expect(rows[0].quote).toMatch(/How do I get alerts/);

    // Second run: only the 4 not yet suggested remain.
    ai.mockImplementationOnce(async (_db, call) => {
      const prompt = (call as { prompt: string }).prompt;
      const ids = [...prompt.matchAll(/id="E(\d+)"/g)].map((m) => ({ id: Number(m[1]) }));
      expect(ids).toHaveLength(4);
      return judge(ids) as never;
    });
    const res2 = await runCommunityScout(db, { organizationId: orgId, productId: product.id });
    expect(res2.created).toBe(4);
    rows = await db.select().from(findings).where(and(eq(findings.organizationId, orgId), eq(findings.category, "community")));
    expect(new Set(rows.map((r) => r.sourceUrl)).size).toBe(12);
  });

  it("rejects replies without disclosure, naming the product twice, or too long", async () => {
    const a = await ev("https://se.example/d/1", "How do I get alerts when my site is down");
    const b = await ev("https://se.example/d/2", "How can I be told if my website goes offline");
    const c = await ev("https://se.example/d/3", "What is a good way to watch my website uptime");
    collect.mockResolvedValue({ evidence: [a, b, c], errors: [], skipped: [] });
    ai.mockResolvedValueOnce(
      okAi({
        judgements: [
          { evidenceId: a.id, relevant: true, relevance: 90, reason: "r", reply: "Just use cron. Try Pingly, it is great." },
          { evidenceId: b.id, relevant: true, relevance: 90, reason: "r", reply: `${reply()} Pingly again.` },
          { evidenceId: c.id, relevant: true, relevance: 90, reason: "r", reply: `${"word ".repeat(160)} I make Pingly` },
        ],
      }),
    );
    const res = await runCommunityScout(db, { organizationId: orgId, productId: product.id });
    expect(res.created).toBe(0);
  });

  it("is blocked and drafts nothing when AI is unavailable", async () => {
    const a = await ev("https://se.example/e/1", "How do I get alerts when my site is down");
    collect.mockResolvedValue({ evidence: [a], errors: [], skipped: [] });
    ai.mockResolvedValue(noAi);
    const res = await runCommunityScout(db, { organizationId: orgId, productId: product.id });
    expect(res.blocked).toBeTruthy();
    expect(await db.select().from(findings).where(and(eq(findings.organizationId, orgId), eq(findings.category, "community")))).toHaveLength(0);
    expect(await db.select({ id: evidence.id }).from(evidence).where(eq(evidence.organizationId, orgId))).toHaveLength(1);
  });
});
