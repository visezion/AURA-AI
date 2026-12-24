import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct, makeUser } from "./db";
import type { Db } from "@/db";
import * as S from "@/db/schema";
import type { SessionContext } from "@/server/auth-core";

const h = vi.hoisted(() => ({ db: null as unknown, session: null as unknown, revalidated: [] as string[] }));

vi.mock("@/db", async (orig) => ({ ...(await orig<typeof import("@/db")>()), getDb: async () => h.db, getSystemDb: async () => h.db }));
vi.mock("@/server/auth", () => ({
  requireSession: async () => h.session,
  getSession: async () => h.session,
}));
vi.mock("next/cache", () => ({ revalidatePath: (p: string) => void h.revalidated.push(p) }));
// Like Next: redirect() throws, so a redirect can never be mistaken for a successful write.
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

import { addCompetitor, decideCompetitor } from "@/app/(app)/competitors/actions";
import { queueGrowthTask, setCommunityStatus, setKeywordStatus, setListingStatus } from "@/app/(app)/growth/actions";
import { queueTask, setFindingStatus } from "@/app/(app)/market/actions";
import { draftStrategy, scoreOpportunities, setOpportunityStatus } from "@/app/(app)/opportunities/actions";
import { generateSuggestions, setSuggestionStatus } from "@/app/(app)/product-intel/actions";
import { revokeKeyAction } from "@/app/(app)/settings/api-keys/actions";
import { changeStrategy } from "@/app/(app)/strategy/actions";
import { INTEL_TASKS } from "@/server/intel/tasks";

let db: Db;
let close: () => Promise<void>;
type Side = Awaited<ReturnType<typeof seed>>;
let A: Side;
let B: Side;

async function seed(name: string) {
  const org = await makeOrg(db, { name, autonomyLevel: 5 });
  const user = await makeUser(db, org.id, "admin");
  const product = await makeProduct(db, org.id);
  const base = { organizationId: org.id, productId: product.id };
  const [ev] = await db.insert(S.evidence).values({ organizationId: org.id, productId: product.id, source: "manual", url: `https://e.test/${name}`, contentHash: "h" }).returning();
  const finding = (key: string, category: S.FindingCategory) =>
    db
      .insert(S.findings)
      .values({ ...base, category, claimType: "hypothesis", title: `${name} ${key}`, agent: "market", dedupeKey: `${name}-${key}` })
      .returning()
      .then((r) => r[0]!);
  const f = await finding("f", "demand");
  const fc = await finding("c", "community");
  const [comp] = await db.insert(S.competitors).values({ ...base, name: `Comp ${name}`, website: "https://c.test" }).returning();
  const [snap] = await db.insert(S.competitorSnapshots).values({ organizationId: org.id, competitorId: comp!.id, url: "https://c.test", contentHash: "x" }).returning();
  const [opp] = await db.insert(S.opportunities).values({ ...base, title: `Opp ${name}`, dedupeKey: `o-${name}` }).returning();
  const [strat] = await db.insert(S.strategies).values({ ...base, opportunityId: opp!.id, title: `Strat ${name}`, status: "draft" }).returning();
  const [kw] = await db.insert(S.keywords).values({ ...base, keyword: `kw ${name}` }).returning();
  const [lt] = await db.insert(S.listingTargets).values({ ...base, name: `Dir ${name}`, url: `https://dir.test/${name}` }).returning();
  const [exp] = await db.insert(S.experiments).values({ ...base, hypothesis: "h", metric: "m" }).returning();
  const [link] = await db.insert(S.entityLinks).values({ organizationId: org.id, fromType: "finding", fromId: f.id, relation: "supports", toType: "opportunity", toId: opp!.id }).returning();
  const [sug] = await db.insert(S.productSuggestions).values({ ...base, title: `Sug ${name}`, dedupeKey: `s-${name}` }).returning();
  const [conv] = await db.insert(S.conversions).values({ ...base, kind: "signup", source: "manual", externalId: `c-${name}` }).returning();
  const [key] = await db.insert(S.apiKeys).values({ organizationId: org.id, name: `Key ${name}`, prefix: "aura_x", keyHash: `hash-${name}` }).returning();
  const session = { user: { id: user.id, email: user.email, name: user.name }, organization: org, role: "admin", sessionId: `sess-${name}` } as SessionContext;
  return { org, user, product, ev, f, fc, comp, snap, opp, strat, kw, lt, exp, link, sug, conv, key, session };
}

const TABLES = [S.evidence, S.findings, S.competitors, S.competitorSnapshots, S.opportunities, S.strategies, S.keywords, S.listingTargets, S.experiments, S.entityLinks, S.productSuggestions, S.conversions, S.apiKeys] as const;

async function snapshotOf(orgId: number): Promise<string> {
  const out: unknown[] = [];
  for (const t of TABLES) {
    const rows = await db.select().from(t).where(eq(t.organizationId, orgId));
    out.push(rows.sort((x, y) => x.id - y.id));
  }
  out.push((await db.select().from(S.jobs).where(eq(S.jobs.organizationId, orgId))).length);
  return JSON.stringify(out);
}

const form = (o: Record<string, string | number>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) fd.set(k, String(v));
  return fd;
};

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  h.db = db;
  A = await seed("alpha");
  B = await seed("beta");
  h.session = A.session; // signed in as org A's admin
});
afterAll(() => close());

describe("growth actions never touch another organisation's rows", () => {
  it("seeded rows exist in every org-scoped growth table for both orgs", async () => {
    for (const t of TABLES) {
      for (const o of [A.org.id, B.org.id]) {
        expect((await db.select().from(t).where(eq(t.organizationId, o))).length).toBeGreaterThan(0);
      }
    }
  });

  it("org A's admin cannot change org B's data through any mutating action", async () => {
    const before = await snapshotOf(B.org.id);
    const task = INTEL_TASKS[0]!;
    const notFound = /not found|cannot be changed/i;
    const calls: [string, () => Promise<unknown>][] = [
      ["market.queueTask", () => queueTask(B.product.id, task, "/market")],
      ["market.setFindingStatus", () => setFindingStatus(B.f.id, "dismissed")],
      ["competitors.decideCompetitor", () => decideCompetitor(B.comp.id, "dismissed")],
      ["competitors.addCompetitor", () => addCompetitor(B.product.id, form({ name: "Intruder", website: "https://intruder.test" }))],
      ["opportunities.scoreOpportunities", () => scoreOpportunities(form({ productId: B.product.id }))],
      ["opportunities.setOpportunityStatus", () => setOpportunityStatus(B.opp.id, "dismissed")],
      ["opportunities.draftStrategy", () => draftStrategy(B.opp.id)],
      ["strategy.changeStrategy approve", () => changeStrategy(B.strat.id, "approve")],
      ["strategy.changeStrategy retire", () => changeStrategy(B.strat.id, "retire")],
      ["growth.queueGrowthTask", () => queueGrowthTask(form({ productId: B.product.id, task: "seo" }))],
      ["product-intel.generateSuggestions", () => generateSuggestions(B.product.id)],
      ["product-intel.setSuggestionStatus", () => setSuggestionStatus(B.sug.id, "rejected")],
    ];
    for (const [name, call] of calls) {
      // Every one must fail loudly; a swallowed NEXT_REDIRECT would mean the write went through.
      await expect(call(), name).rejects.toThrow(notFound);
    }
    // These update with an org filter and no row check: they must be silent no-ops.
    await setKeywordStatus(form({ id: B.kw.id, status: "dismissed" }));
    await setListingStatus(form({ id: B.lt.id, status: "listed", listingUrl: "https://evil.test/x" }));
    await setCommunityStatus(form({ id: B.fc.id, status: "dismissed" }));
    await revokeKeyAction(B.key.id);

    expect(await snapshotOf(B.org.id)).toBe(before);
    const [key] = await db.select().from(S.apiKeys).where(eq(S.apiKeys.id, B.key.id));
    expect(key!.revokedAt).toBeNull();
  });

  it("control: the same actions do work on org A's own rows (so the checks above are meaningful)", async () => {
    await setFindingStatus(A.f.id, "dismissed");
    expect((await db.select().from(S.findings).where(eq(S.findings.id, A.f.id)))[0]!.status).toBe("dismissed");
    await setKeywordStatus(form({ id: A.kw.id, status: "target" }));
    expect((await db.select().from(S.keywords).where(eq(S.keywords.id, A.kw.id)))[0]!.status).toBe("target");
    await changeStrategy(A.strat.id, "approve");
    expect((await db.select().from(S.strategies).where(eq(S.strategies.id, A.strat.id)))[0]!.status).toBe("approved");
    await revokeKeyAction(A.key.id);
    expect((await db.select().from(S.apiKeys).where(eq(S.apiKeys.id, A.key.id)))[0]!.revokedAt).not.toBeNull();
    // redirect really throws in this harness, so a redirecting action is visible, not hidden
    await expect(decideCompetitor(A.comp.id, "confirmed")).resolves.toBeUndefined();
    await expect(queueTask(A.product.id, INTEL_TASKS[0]!, "/market")).rejects.toThrow(/^NEXT_REDIRECT:\/market\?product=/);
  });
});
