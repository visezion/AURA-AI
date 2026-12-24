import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { competitorSnapshots, competitors, findings } from "@/db/schema";

const m = vi.hoisted(() => ({ runAI: vi.fn(), collect: vi.fn(), fetchPage: vi.fn() }));
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => m.runAI(...a) }));
vi.mock("@/server/research/collect", () => ({ collectEvidence: (...a: unknown[]) => m.collect(...a) }));
vi.mock("@/server/research/web", () => ({ fetchPublicPage: (...a: unknown[]) => m.fetchPage(...a) }));

import { buildComparison, runCompetitorDiscovery, runCompetitorRadar, runMarketIntel } from "@/server/agents/intel";
import { saveEvidence } from "@/server/research/store";

process.env.AURA_POLITE_DELAY_MS = "0";

let db: Db;
let close: () => Promise<void>;
let orgId: number;
let otherOrgId: number;
let productId: number;

const aiOk = (data: unknown) => ({ ok: true, data, text: "", model: "m", provider: "p", costMicros: 5 });
const aiOff = { ok: false, reason: "not_configured", message: "No AI model is set up for this agent", costMicros: 0 };

async function ev(org: number, url: string, title: string, excerpt: string) {
  const [row] = await saveEvidence(db, { organizationId: org, productId: org === orgId ? productId : null, query: "q", items: [{ source: "hackernews", url, title, excerpt, publishedAt: new Date("2026-01-02"), signals: {} }] });
  return row!;
}

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  orgId = (await makeOrg(db)).id;
  otherOrgId = (await makeOrg(db)).id;
  productId = (await makeProduct(db, orgId, { name: "Taskly", tagline: "Simple task tracking", description: "Plan projects.\nShare boards with your team." })).id;
});
afterAll(() => close());
beforeEach(() => {
  m.runAI.mockReset();
  m.collect.mockReset();
  m.fetchPage.mockReset();
});

const input = () => ({ organizationId: orgId, productId });

describe("runMarketIntel", () => {
  it("downgrades a fact whose quote is not in the evidence, and ignores foreign evidence ids", async () => {
    const mine = await ev(orgId, "https://news.example/a", "Looking for a simple task tracker", "I want a simple task tracker that does not need a setup week.");
    const foreign = await ev(otherOrgId, "https://news.example/foreign", "Foreign", "Something about trackers from another organisation entirely.");
    m.collect.mockResolvedValue({ evidence: [mine], errors: [], skipped: [] });
    m.runAI.mockResolvedValue(
      aiOk({
        findings: [
          { category: "demand", title: "People want simple trackers", claimType: "fact", quote: "this sentence is not in the evidence at all", evidenceIds: [`E${mine.id}`], confidence: 95, impact: "high" },
          { category: "pain", title: "Only foreign evidence", claimType: "fact", quote: "Something about trackers from another organisation", evidenceIds: [`E${foreign.id}`, "E99999"], confidence: 80, impact: "low" },
          { category: "pain", title: "Setup takes too long", claimType: "fact", quote: "does not need a setup week", evidenceIds: [mine.id], confidence: 90, impact: "medium" },
        ],
      }),
    );
    const r = await runMarketIntel(db, input());
    expect(r.created).toBe(2);
    const rows = await db.select().from(findings).where(eq(findings.organizationId, orgId));
    const demand = rows.find((f) => f.category === "demand")!;
    expect(demand.claimType).toBe("inference");
    expect(demand.quote).toBe("");
    expect(demand.sourceUrl).toBe("https://news.example/a");
    expect(rows.find((f) => f.title === "Only foreign evidence")).toBeUndefined();
    const real = rows.find((f) => f.title === "Setup takes too long")!;
    expect(real.claimType).toBe("fact");
    expect(real.evidenceIds).toEqual([mine.id]);
    expect(await db.select().from(findings).where(eq(findings.organizationId, otherOrgId))).toHaveLength(0);
  });

  it("with no AI: stores nothing invented and returns blocked with the reason", async () => {
    const mine = await ev(orgId, "https://news.example/b", "Another thread", "People discuss task tracking tools at length here.");
    const before = (await db.select().from(findings)).length;
    m.collect.mockResolvedValue({ evidence: [mine], errors: [], skipped: [] });
    m.runAI.mockResolvedValue(aiOff);
    const r = await runMarketIntel(db, input());
    expect(r.blocked).toMatch(/No AI model/);
    expect(r.created).toBe(0);
    expect(r.usedAi).toBe(false);
    expect((await db.select().from(findings)).length).toBe(before);
  });
});

describe("runCompetitorDiscovery", () => {
  it("keeps only candidates named in the cited evidence, never confirmed", async () => {
    const e = await ev(orgId, "https://news.example/alt", "Alternatives to Taskly?", "I switched from Taskly to Boardwise last year and liked it.");
    m.collect.mockResolvedValue({ evidence: [e], errors: [], skipped: [] });
    m.runAI.mockResolvedValue(
      aiOk({
        candidates: [
          { name: "Boardwise", website: "boardwise.example", reason: "Mentioned as a switch target", evidenceIds: [`E${e.id}`] },
          { name: "Madeupco", website: "https://madeup.example", reason: "Invented", evidenceIds: [`E${e.id}`] },
        ],
      }),
    );
    const r = await runCompetitorDiscovery(db, input());
    expect(r.created).toBe(1);
    const rows = await db.select().from(competitors).where(eq(competitors.productId, productId));
    expect(rows.map((c) => c.name)).toEqual(["Boardwise"]);
    expect(rows[0]!.status).toBe("candidate");
    expect(rows[0]!.discoveredBy).toBe("agent");
    expect(rows[0]!.website).toBe("https://boardwise.example");
    const f = await db.select().from(findings).where(and(eq(findings.organizationId, orgId), eq(findings.category, "competitor")));
    expect(f).toHaveLength(1);
    expect(f[0]!.claimType).toBe("inference");
  });
});

describe("runCompetitorRadar", () => {
  let compId: number;
  const page = (text: string) => ({ url: "https://rival.example", title: "Rival", text, fetchedAt: new Date() });
  beforeAll(async () => {
    const [c] = await db.insert(competitors).values({ organizationId: orgId, productId, name: "Rival", website: "https://rival.example", status: "confirmed" }).returning();
    compId = c!.id;
  });
  const changes = () => db.select().from(findings).where(and(eq(findings.organizationId, orgId), eq(findings.category, "competitor_change")));
  const home = (text: string) =>
    m.fetchPage.mockImplementation(async (url: string) => {
      if (url === "https://rival.example") return page(text);
      throw new Error("404");
    });

  it("records a baseline first, no finding when unchanged, and a change finding with a verbatim quote when the hash differs", async () => {
    m.runAI.mockResolvedValue(aiOff);
    const v1 = "Rival helps teams plan work.\nPricing starts at nine dollars per month.\nBoards and timelines included.";
    home(v1);
    await runCompetitorRadar(db, input());
    expect(await changes()).toHaveLength(0);
    expect(await db.select().from(competitorSnapshots).where(eq(competitorSnapshots.competitorId, compId))).toHaveLength(1);

    await runCompetitorRadar(db, input());
    expect(await changes()).toHaveLength(0);
    expect(await db.select().from(competitorSnapshots).where(eq(competitorSnapshots.competitorId, compId))).toHaveLength(1);

    home("Rival helps teams plan work.\nPricing starts at twelve dollars per month.\nBoards and timelines included.");
    await runCompetitorRadar(db, input());
    const rows = await changes();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.claimType).toBe("fact");
    expect(rows[0]!.quote).toBe("Pricing starts at twelve dollars per month.");
    expect(rows[0]!.detail).toContain("nine dollars");
    expect(rows[0]!.sourceUrl).toBe("https://rival.example/");
  });

  it("drops profile items whose quote is not on the page", async () => {
    home("Rival helps teams plan work.\nPricing starts at twelve dollars per month.\nBoards and timelines included.");
    m.runAI.mockResolvedValue(aiOk({ features: [{ name: "Timelines", quote: "Boards and timelines included." }, { name: "Time travel", quote: "Travel through time with one click." }], pricing: [], audience: [], positioning: [] }));
    await db.update(competitors).set({ profile: {} }).where(eq(competitors.id, compId));
    await runCompetitorRadar(db, input());
    const [c] = await db.select().from(competitors).where(eq(competitors.id, compId));
    const profile = c!.profile as { features: { name: string }[]; checkedAt: string };
    expect(profile.features.map((f) => f.name)).toEqual(["Timelines"]);
    expect(profile.checkedAt).toBeTruthy();
    expect(c!.lastCheckedAt).not.toBeNull();
  });

  it("buildComparison never says no, and is verified only with quotes", async () => {
    const cmp = await buildComparison(db, orgId, productId);
    expect(cmp.columns.map((c) => c.name)).toEqual(["Taskly", "Rival"]);
    for (const row of cmp.rows) for (const cell of row.cells) expect(["yes", "unknown"]).toContain(cell.state);
    const boards = cmp.rows.find((r) => r.feature === "Timelines")!;
    expect(boards.cells[0]!.state).toBe("unknown"); // product does not state it
    expect(boards.cells[1]).toMatchObject({ state: "yes", quote: "Boards and timelines included." });
    expect(cmp.verified).toBe(true);
    // A quote that is no longer on the page turns the cell back to unknown.
    await db.update(competitors).set({ profile: { features: [{ name: "Timelines", quote: "Gone from the page entirely.", sourceUrl: "https://rival.example" }] } }).where(eq(competitors.id, compId));
    const stale = await buildComparison(db, orgId, productId);
    expect(stale.rows.find((r) => r.feature === "Timelines")).toBeUndefined();
  });
});
