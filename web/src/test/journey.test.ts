import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db";
import { apiKeys, conversions, evidence, trafficDaily, organizations } from "@/db/schema";
import { createApiKey, rotateSigningSecret } from "@/server/api-keys";
import { maintenance } from "@/server/agents/maintenance";
import { biggestDropOff, computeCac, computeTransitions, journeyReport, type Stage } from "@/server/journey/funnel";
import { signBody, verifySignature } from "@/server/revenue/ingest";
import { wilsonInterval } from "@/server/stats";
import { createTestDb, makeOrg, makeProduct } from "./db";

let db: Db;
let close: () => Promise<void>;

vi.mock("@/db", async (orig) => {
  const actual = await orig<typeof import("@/db")>();
  return { ...actual, getDb: async () => db, getSystemDb: async () => db };
});

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => close());

const DAY = 86_400_000;
const post = async (path: string, key: string | null, payload: unknown, headers: Record<string, string> = {}, raw?: string) => {
  const mod = path === "events" ? await import("@/app/api/v1/events/route") : await import("@/app/api/v1/conversions/route");
  return mod.POST(
    new Request(`http://x/api/v1/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
      body: raw ?? JSON.stringify(payload),
    }),
  );
};
const collect = async (payload: unknown, headers: Record<string, string> = {}) => {
  const { POST } = await import("@/app/api/v1/collect/route");
  return POST(new Request("http://x/api/v1/collect", { method: "POST", headers: { "content-type": "text/plain", ...headers }, body: JSON.stringify(payload) }));
};

describe("events API", () => {
  it("enforces scopes, batches, dedupes and isolates tenants", async () => {
    const org = await makeOrg(db);
    const other = await makeOrg(db);
    const product = await makeProduct(db, org.id);
    const otherProduct = await makeProduct(db, other.id);
    const events = (await createApiKey(db, org.id, "e", ["events:write"], null)).key;
    const convOnly = (await createApiKey(db, org.id, "c", ["conversions:write"], null)).key;
    const pk = (await createApiKey(db, org.id, "pk", [], null, { publishable: true })).key;
    expect(pk.startsWith("aura_pk_")).toBe(true);

    const one = { product: product.slug, kind: "signup", externalId: "u1" };
    expect((await post("events", null, one)).status).toBe(401);
    expect((await post("events", convOnly, one)).status).toBe(403);
    expect((await post("events", pk, one)).status).toBe(403); // publishable key cannot write events
    expect((await post("conversions", events, one)).status).toBe(403);
    expect((await post("events", events, { ...one, externalId: undefined })).status).toBe(422);
    expect((await post("events", events, { ...one, product: otherProduct.slug })).status).toBe(404);

    expect((await post("events", events, one)).status).toBe(201);
    expect((await post("events", events, one)).status).toBe(200);

    const batch = {
      events: [
        { product: product.slug, kind: "signup", externalId: "u1" },
        { product: product.slug, kind: "purchase", externalId: "o1", value: 10 },
        { product: product.slug, kind: "visit", page: "/pricing?x=1", utm: { source: "Mastodon", medium: "social" } },
        { product: otherProduct.slug, kind: "signup", externalId: "x" },
      ],
    };
    const res = await post("events", events, batch);
    const body = (await res.json()) as { created: number; duplicates: number; visits: number; errors: number };
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ created: 1, duplicates: 1, visits: 1, errors: 1 });
    expect((await post("events", events, { events: Array.from({ length: 101 }, (_, i) => ({ product: product.slug, kind: "signup", externalId: `b${i}` })) })).status).toBe(422);

    const [t] = await db.select().from(trafficDaily).where(eq(trafficDaily.productId, product.id));
    expect(t).toMatchObject({ origin: "sdk", path: "/pricing", source: "mastodon", medium: "social", visits: 1 });
    expect(await db.select().from(conversions).where(eq(conversions.productId, otherProduct.id))).toHaveLength(0);
    expect((await post("conversions", convOnly, { ...one, externalId: "c1" })).status).toBe(201);
  });

  it("verifies signatures: valid, expired, mismatch, missing", async () => {
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id);
    const k = await createApiKey(db, org.id, "s", ["events:write"], null, { signing: true });
    const secret = k.signingSecret!;
    expect(secret.startsWith("whsec_")).toBe(true);
    const [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, k.id));
    expect(row!.signingSecret).not.toContain(secret);
    const raw = JSON.stringify({ product: product.slug, kind: "purchase", value: 5, externalId: "s1" });
    const now = Math.floor(Date.now() / 1000);

    expect((await post("events", k.key, null, {}, raw)).status).toBe(401);
    expect((await post("events", k.key, null, { "x-aura-signature": signBody(secret, raw, now - 600) }, raw)).status).toBe(401);
    expect((await post("events", k.key, null, { "x-aura-signature": signBody("whsec_wrong", raw, now) }, raw)).status).toBe(401);
    expect((await post("events", k.key, null, { "x-aura-signature": signBody(secret, raw + " ", now) }, raw)).status).toBe(401);
    expect((await post("events", k.key, null, { "x-aura-signature": "garbage" }, raw)).status).toBe(401);
    const ok = await post("events", k.key, null, { "x-aura-signature": signBody(secret, raw, now) }, raw);
    expect(ok.status).toBe(201);
    const [c] = await db.select().from(conversions).where(and(eq(conversions.productId, product.id), eq(conversions.externalId, "s1")));
    expect(c!.signed).toBe(true);

    // rotating invalidates the old secret
    const fresh = await rotateSigningSecret(db, org.id, k.id);
    expect(fresh).not.toBe(secret);
    const raw2 = JSON.stringify({ product: product.slug, kind: "purchase", externalId: "s2" });
    expect((await post("events", k.key, null, { "x-aura-signature": signBody(secret, raw2, now) }, raw2)).status).toBe(401);
    expect((await post("events", k.key, null, { "x-aura-signature": signBody(fresh!, raw2, now) }, raw2)).status).toBe(201);

    // unsigned keys still work and are stored unsigned
    const plain = (await createApiKey(db, org.id, "p", ["events:write"], null)).key;
    await post("events", plain, { product: product.slug, kind: "signup", externalId: "p1" });
    const [u] = await db.select().from(conversions).where(eq(conversions.externalId, "p1"));
    expect(u!.signed).toBe(false);
    expect(verifySignature("s", `t=${now},v1=${"a".repeat(64)}`, "x").ok).toBe(false);
  });
});

describe("collect endpoint", () => {
  it("accepts only publishable visit keys, checks origin, ignores bots, sets no cookies", async () => {
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id, { url: "https://www.example.com/" });
    const open = await makeProduct(db, org.id, { url: "" });
    const pk = (await createApiKey(db, org.id, "pk", [], null, { publishable: true })).key;
    const server = (await createApiKey(db, org.id, "srv", ["events:write"], null)).key;
    const good = { "user-agent": "Mozilla/5.0", origin: "https://example.com" };
    const base = { k: pk, p: product.slug, u: "/pricing?utm_source=x", s: "newsletter", m: "email", c: "launch", r: "news.ycombinator.com" };

    expect((await collect({ ...base, k: server }, good)).status).toBe(401); // server keys have no events:visit scope
    expect((await collect({ ...base, k: "aura_pk_nope" }, good)).status).toBe(401);
    expect((await collect(base, { "user-agent": "Mozilla/5.0", origin: "https://evil.example" })).status).toBe(403);
    expect((await collect(base, { "user-agent": "Mozilla/5.0" })).status).toBe(403);
    expect((await collect({ ...base, p: "nope" }, good)).status).toBe(404);

    const bot = await collect(base, { ...good, "user-agent": "Googlebot/2.1" });
    expect(bot.status).toBe(204);
    expect(await db.select().from(trafficDaily).where(eq(trafficDaily.productId, product.id))).toHaveLength(0);

    const res = await collect(base, good);
    expect(res.status).toBe(204);
    expect(res.headers.get("set-cookie")).toBeNull();
    const [row] = await db.select().from(trafficDaily).where(eq(trafficDaily.productId, product.id));
    expect(row).toMatchObject({ path: "/pricing", source: "newsletter", medium: "email", campaign: "launch", origin: "sdk", visits: 1 });
    await collect(base, good);
    const [again] = await db.select().from(trafficDaily).where(eq(trafficDaily.productId, product.id));
    expect(again!.visits).toBe(2);

    // referrer becomes the source when no utm is given; product without a URL accepts any origin
    expect((await collect({ k: pk, p: open.slug, u: "/", r: "news.ycombinator.com" }, { "user-agent": "Mozilla/5.0", origin: "https://anything.test" })).status).toBe(204);
    const [ref] = await db.select().from(trafficDaily).where(eq(trafficDaily.productId, open.id));
    expect(ref).toMatchObject({ source: "news.ycombinator.com", medium: "referral" });

    // a publishable key of another organisation cannot reach this product
    const other = await makeOrg(db);
    const otherPk = (await createApiKey(db, other.id, "pk", [], null, { publishable: true })).key;
    expect((await collect({ ...base, k: otherPk }, good)).status).toBe(404);
  });
});

describe("retention purge", () => {
  it("deletes only rows older than each organisation's retention", async () => {
    const a = await makeOrg(db);
    const b = await makeOrg(db);
    await db.update(organizations).set({ retentionDays: 30 }).where(eq(organizations.id, a.id));
    const pa = await makeProduct(db, a.id);
    const pb = await makeProduct(db, b.id);
    const old = new Date(Date.now() - 100 * DAY);
    const recent = new Date(Date.now() - 5 * DAY);
    for (const [org, prod] of [[a, pa], [b, pb]] as const) {
      await db.insert(conversions).values([
        { organizationId: org.id, productId: prod.id, kind: "signup", source: "api", externalId: "old", occurredAt: old },
        { organizationId: org.id, productId: prod.id, kind: "signup", source: "api", externalId: "new", occurredAt: recent },
      ]);
      await db.insert(trafficDaily).values([
        { organizationId: org.id, productId: prod.id, day: old.toISOString().slice(0, 10), path: "/", visits: 1 },
        { organizationId: org.id, productId: prod.id, day: recent.toISOString().slice(0, 10), path: "/", visits: 1 },
      ]);
      await db.insert(evidence).values([
        { organizationId: org.id, productId: prod.id, source: "manual", url: `https://e/${org.id}/old`, contentHash: "h", collectedAt: old },
        { organizationId: org.id, productId: prod.id, source: "manual", url: `https://e/${org.id}/new`, contentHash: "h", collectedAt: recent },
      ]);
    }
    const res = await maintenance(db);
    expect(res.retention.conversions).toBeGreaterThanOrEqual(1);
    const count = async (orgId: number) => ({
      c: (await db.select().from(conversions).where(eq(conversions.organizationId, orgId))).length,
      t: (await db.select().from(trafficDaily).where(eq(trafficDaily.organizationId, orgId))).length,
      e: (await db.select().from(evidence).where(eq(evidence.organizationId, orgId))).length,
    });
    expect(await count(a.id)).toEqual({ c: 1, t: 1, e: 1 }); // 30-day retention: the 100-day-old rows are gone
    expect(await count(b.id)).toEqual({ c: 2, t: 2, e: 2 }); // default 400 days keeps everything
  });
});

describe("funnel math", () => {
  const st = (key: Stage["key"], count: number | null, over: Partial<Stage> = {}): Stage => ({ key, label: key, count, unit: "", detail: "", real: count !== null, comparable: true, ...over });

  it("shows rates only when both stages are real and the earlier has at least 20", () => {
    const stages = [
      st("discovery", 100, { comparable: false }),
      st("awareness", 50, { comparable: false }),
      st("visit", 200),
      st("interest", 50),
      st("registration", 10),
      st("trial", null),
      st("conversion", 3),
      st("retention", 1),
    ];
    const t = computeTransitions(stages);
    expect(t[0]!.rate).toBeNull();
    expect(t[2]).toMatchObject({ from: "visit", to: "interest", rate: 0.25 });
    expect(t[3]).toMatchObject({ from: "interest", to: "registration", rate: 0.2 });
    expect(t[4]!.rate).toBeNull(); // trial has no data
    expect(t[4]!.note).toContain("not enough data");
    expect(t[5]!.rate).toBeNull();
    const small = computeTransitions([st("visit", 19), st("interest", 10)]);
    expect(small[0]!.rate).toBeNull();
    expect(small[0]!.note).toContain("not enough data");
    expect(computeTransitions([st("visit", 20), st("interest", 10)])[0]!.rate).toBe(0.5);
    const drop = biggestDropOff(t);
    expect(drop?.from).toBe("interest");
    expect(drop?.recommendation).toMatch(/does not prove why/);
  });

  it("computes Wilson intervals", () => {
    const w = wilsonInterval(10, 100)!;
    expect(w.rate).toBe(0.1);
    expect(w.low).toBeCloseTo(0.0552, 3);
    expect(w.high).toBeCloseTo(0.1744, 3);
    expect(wilsonInterval(0, 0)).toBeNull();
    expect(wilsonInterval(0, 10)!.low).toBe(0);
  });

  it("labels CAC as operating cost only", () => {
    const c = computeCac({ operatingCostMicros: 3_000_000, newPayingCustomers: 2, zeroBudget: true });
    expect(c.cacMicros).toBe(1_500_000);
    expect(c.label).toContain("operating cost only");
    expect(c.paidSpendMicros).toBe(0);
    expect(c.note).toContain("zero-budget");
    expect(computeCac({ operatingCostMicros: 5, newPayingCustomers: 0, zeroBudget: true }).cacMicros).toBeNull();
  });

  it("builds a report from real rows", async () => {
    const org = await makeOrg(db);
    const p = await makeProduct(db, org.id);
    const today = new Date().toISOString().slice(0, 10);
    await db.insert(trafficDaily).values({ organizationId: org.id, productId: p.id, day: today, path: "/", source: "x", visits: 40, origin: "sdk" });
    await db.insert(conversions).values([
      { organizationId: org.id, productId: p.id, kind: "signup", source: "api", externalId: "a", utmSource: "x" },
      { organizationId: org.id, productId: p.id, kind: "purchase", source: "api", externalId: "b", utmSource: "x", valueMicros: 5_000_000 },
    ]);
    const r = await journeyReport(db, org.id, { productId: p.id, from: new Date(Date.now() - DAY), to: new Date(Date.now() + DAY) });
    expect(r.stages.find((s) => s.key === "visit")!.count).toBe(40);
    expect(r.stages.find((s) => s.key === "registration")!.count).toBe(1);
    expect(r.cac.newPayingCustomers).toBe(1);
    expect(r.sources[0]).toMatchObject({ source: "x", visits: 40, signups: 1, paying: 1 });
    expect(r.attribution).toBe("last-touch");
  });
});
