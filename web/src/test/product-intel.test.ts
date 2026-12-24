import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { entityLinks, productSuggestions } from "@/db/schema";

const m = vi.hoisted(() => ({ runAI: vi.fn() }));
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => m.runAI(...a) }));

import { acceptedSuggestions, runProductIntel } from "@/server/agents/product-intel";
import { recordFinding } from "@/server/intel/findings";
import { saveEvidence } from "@/server/research/store";

let db: Db;
let close: () => Promise<void>;
let orgId: number;
let otherOrgId: number;
let productId: number;
let otherProductId: number;
const aiOk = (data: unknown) => ({ ok: true, data, text: "", model: "m", provider: "p", costMicros: 7 });
const aiOff = { ok: false, reason: "not_configured", message: "No AI", costMicros: 0 };

async function mkFinding(org: number, prod: number, title: string, claimType: "fact" | "inference" | "hypothesis", urlKey: string) {
  const [e] = await saveEvidence(db, {
    organizationId: org,
    productId: prod,
    query: "q",
    items: [{ source: "hackernews", url: `https://example.com/${urlKey}`, title: `Post ${urlKey}`, excerpt: `I really wish it had ${title} support please`, publishedAt: new Date("2026-01-02"), signals: {} }],
  });
  const r = await recordFinding(db, {
    organizationId: org,
    productId: prod,
    agent: "market",
    category: "feature_request",
    claimType,
    title,
    quote: claimType === "fact" ? `I really wish it had ${title} support please` : undefined,
    evidence: claimType === "hypothesis" ? [] : [e!],
    confidence: 90,
    impact: "medium",
  });
  return r.id;
}

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  orgId = (await makeOrg(db)).id;
  otherOrgId = (await makeOrg(db)).id;
  productId = (await makeProduct(db, orgId)).id;
  otherProductId = (await makeProduct(db, otherOrgId)).id;
});
afterAll(() => close());
beforeEach(async () => {
  m.runAI.mockReset();
  await db.delete(productSuggestions);
});

const sug = (over: Record<string, unknown>) => ({ kind: "feature", title: "Dark mode", problem: "p", proposal: "q", findingIds: [], impact: "medium", confidence: 95, ...over });

describe("runProductIntel", () => {
  it("is blocked without findings", async () => {
    const lonely = (await makeProduct(db, orgId)).id;
    const r = await runProductIntel(db, { organizationId: orgId, productId: lonely });
    expect(r.blocked).toMatch(/market research/i);
    expect(m.runAI).not.toHaveBeenCalled();
  });

  it("drops foreign ids and unsupported suggestions, computes evidence and caps confidence", async () => {
    const f1 = await mkFinding(orgId, productId, "alpha", "inference", "a1");
    const f2 = await mkFinding(orgId, productId, "beta", "inference", "a2");
    const hyp = await mkFinding(orgId, productId, "gamma", "hypothesis", "a3");
    const fact = await mkFinding(orgId, productId, "delta", "fact", "a4");
    const foreign = await mkFinding(otherOrgId, otherProductId, "foreign", "fact", "b1");
    m.runAI.mockResolvedValue(
      aiOk({
        suggestions: [
          sug({ title: "Two inferences", findingIds: [f1, f2, foreign] }),
          sug({ title: "Only foreign", findingIds: [foreign] }),
          sug({ title: "Hypothesis only", findingIds: [hyp] }),
          sug({ title: "With a fact", findingIds: [fact], kind: "pricing" }),
        ],
      }),
    );
    const r = await runProductIntel(db, { organizationId: orgId, productId });
    expect(r.created).toBe(3);
    const rows = await db.select().from(productSuggestions).where(eq(productSuggestions.organizationId, orgId));
    const by = Object.fromEntries(rows.map((x) => [x.title, x]));
    expect(by["Only foreign"]).toBeUndefined();
    expect(by["Two inferences"]!.findingIds.sort()).toEqual([f1, f2].sort());
    expect(by["Two inferences"]!.evidenceCount).toBe(2);
    expect(by["Two inferences"]!.confidence).toBe(80);
    expect(by["Hypothesis only"]!.confidence).toBe(40);
    expect(by["With a fact"]!.confidence).toBe(95);
    const links = await db.select().from(entityLinks).where(and(eq(entityLinks.organizationId, orgId), eq(entityLinks.relation, "based_on"), eq(entityLinks.fromType, "product_suggestion")));
    expect(links.length).toBe(4);
  });

  it("keeps a person's status on re-run and does not duplicate", async () => {
    const f = await mkFinding(orgId, productId, "epsilon", "inference", "c1");
    m.runAI.mockResolvedValue(aiOk({ suggestions: [sug({ title: "Export CSV", findingIds: [f] })] }));
    await runProductIntel(db, { organizationId: orgId, productId });
    await db.update(productSuggestions).set({ status: "accepted" }).where(eq(productSuggestions.organizationId, orgId));
    await runProductIntel(db, { organizationId: orgId, productId });
    const rows = await db.select().from(productSuggestions).where(eq(productSuggestions.organizationId, orgId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("accepted");
  });

  it("is blocked and creates nothing when AI is unavailable", async () => {
    await mkFinding(orgId, productId, "zeta", "inference", "d1");
    m.runAI.mockResolvedValue(aiOff);
    const r = await runProductIntel(db, { organizationId: orgId, productId });
    expect(r.blocked).toBeTruthy();
    expect(r.created).toBe(0);
    expect(await db.select().from(productSuggestions)).toHaveLength(0);
  });
});

describe("acceptedSuggestions", () => {
  it("only returns accepted suggestions of the given organisation", async () => {
    const base = { kind: "feature" as const, problem: "p", proposal: "q" };
    await db.insert(productSuggestions).values([
      { ...base, organizationId: orgId, productId, title: "mine", status: "accepted", dedupeKey: "k1" },
      { ...base, organizationId: orgId, productId, title: "mine new", status: "new", dedupeKey: "k2" },
      { ...base, organizationId: otherOrgId, productId: otherProductId, title: "theirs", status: "accepted", dedupeKey: "k3" },
    ]);
    const mine = await acceptedSuggestions(db, orgId, productId);
    expect(mine.map((s) => s.title)).toEqual(["mine"]);
    expect((await acceptedSuggestions(db, orgId, otherProductId))).toHaveLength(0);
  });
});
