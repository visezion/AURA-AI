import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db";
import { apiKeys, campaigns, conversions, leads, posts } from "@/db/schema";
import { createApiKey, revokeApiKey, verifyApiKey } from "@/server/api-keys";
import { createTrackedLink } from "@/server/analytics";
import { revenueReport } from "@/server/revenue/attribution";
import { recordConversion, recordSignupConversion } from "@/server/revenue/record";
import { applyUtm } from "@/server/revenue/utm";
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

const call = async (key: string | null, payload: unknown, raw?: string) => {
  const { POST } = await import("@/app/api/v1/conversions/route");
  return POST(
    new Request("http://x/api/v1/conversions", {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: raw ?? JSON.stringify(payload),
    }),
  );
};

describe("api keys", () => {
  it("creates, verifies, enforces scope and revokes", async () => {
    const org = await makeOrg(db);
    const k = await createApiKey(db, org.id, "k", ["conversions:write"], null);
    expect(k.key.startsWith("aura_")).toBe(true);
    const [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, k.id));
    expect(row.keyHash).not.toContain(k.key);
    expect(row.prefix).toBe(k.key.slice(0, 8));
    expect(await verifyApiKey(db, k.key, "conversions:write")).toEqual({ organizationId: org.id, keyId: k.id });
    expect(await verifyApiKey(db, k.key + "x", "conversions:write")).toBeNull();
    const noScope = await createApiKey(db, org.id, "n", [], null);
    expect(await verifyApiKey(db, noScope.key, "conversions:write")).toBeNull();
    expect(await revokeApiKey(db, org.id, k.id)).toBe(true);
    expect(await verifyApiKey(db, k.key, "conversions:write")).toBeNull();
  });
});

describe("conversions route", () => {
  it("handles auth, validation, tenancy, idempotency and attribution", async () => {
    const org = await makeOrg(db);
    const other = await makeOrg(db);
    const product = await makeProduct(db, org.id, { url: "https://example.com/" });
    const otherProduct = await makeProduct(db, other.id);
    const key = (await createApiKey(db, org.id, "k", ["conversions:write"], null)).key;
    const noScope = (await createApiKey(db, org.id, "n", [], null)).key;
    const base = { product: product.slug, kind: "purchase", value: 25.5, currency: "eur", externalId: "o1" };

    expect((await call(null, base)).status).toBe(401);
    expect((await call("aura_bogus", base)).status).toBe(401);
    expect((await call(noScope, base)).status).toBe(403);
    expect((await call(key, base, "{nope")).status).toBe(422);
    expect((await call(key, { ...base, kind: "bogus" })).status).toBe(422);
    expect((await call(key, { ...base, product: otherProduct.slug })).status).toBe(404);
    expect((await call(key, { ...base, externalId: "f", occurredAt: new Date(Date.now() + 3_600_000).toISOString() })).status).toBe(422);
    expect((await call(key, { ...base, externalId: "old", occurredAt: new Date(Date.now() - 401 * 86_400_000).toISOString() })).status).toBe(422);
    expect((await call(key, base, JSON.stringify({ ...base, note: "x".repeat(20_000) }))).status).toBe(413);

    const [post] = await db.insert(posts).values({ organizationId: org.id, productId: product.id, channel: "mastodon", body: "hello" }).returning();
    const link = await createTrackedLink(db, { organizationId: org.id, productId: product.id, postId: post.id, targetUrl: "https://example.com/" });
    const res = await call(key, { ...base, auraRef: link.code });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: number };
    const dup = await call(key, { ...base, auraRef: link.code });
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ duplicate: true, id });
    const [c] = await db.select().from(conversions).where(eq(conversions.id, id));
    expect(c).toMatchObject({ source: "api", postId: post.id, channel: "mastodon", valueMicros: 25_500_000, currency: "EUR", trackedLinkCode: link.code });
    expect(c.utmSource).toBe("aura");

    // utm.content fallback
    const r2 = await call(key, { ...base, externalId: "o2", utm: { content: link.code } });
    const { id: id2 } = (await r2.json()) as { id: number };
    const [c2] = await db.select().from(conversions).where(eq(conversions.id, id2));
    expect(c2.postId).toBe(post.id);
  });
});

describe("utm", () => {
  it("adds missing params without overwriting", () => {
    const out = applyUtm(new URL("https://e.com/p?utm_source=news&x=1"), { utm_source: "aura", utm_medium: "mastodon", utm_campaign: "c", utm_content: "abc12345" }, "abc12345");
    expect(out.searchParams.get("utm_source")).toBe("news");
    expect(out.searchParams.get("utm_medium")).toBe("mastodon");
    expect(out.searchParams.get("aura_ref")).toBe("abc12345");
    expect(out.searchParams.get("x")).toBe("1");
  });

  it("stores utm at link creation and the redirect uses it", async () => {
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id);
    const [camp] = await db.insert(campaigns).values({ organizationId: org.id, productId: product.id, name: "Spring Launch" }).returning();
    const [post] = await db.insert(posts).values({ organizationId: org.id, productId: product.id, campaignId: camp.id, channel: "bluesky", body: "b" }).returning();
    const link = await createTrackedLink(db, { organizationId: org.id, productId: product.id, postId: post.id, targetUrl: "https://example.com/a?utm_medium=keep" });
    const { GET } = await import("@/app/l/[code]/route");
    const res = await GET(new Request("http://x/l/" + link.code), { params: Promise.resolve({ code: link.code }) });
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("utm_medium")).toBe("keep");
    expect(loc.searchParams.get("utm_source")).toBe("aura");
    expect(loc.searchParams.get("utm_campaign")).toBe("spring-launch");
    expect(loc.searchParams.get("aura_ref")).toBe(link.code);
  });
});

describe("report and landing signups", () => {
  it("sums with refunds, groups per currency, and keeps signup idempotent", async () => {
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id);
    const mk = (externalId: string, kind: "purchase" | "refund", value: number, currency: string) =>
      recordConversion(db, { organizationId: org.id, productId: product.id, kind, value, currency, source: "api", externalId });
    await mk("a", "purchase", 100, "USD");
    await mk("b", "purchase", 40, "EUR");
    await mk("c", "refund", 30, "USD");
    const [lead] = await db.insert(leads).values({ organizationId: org.id, productId: product.id, email: "a@b.co" }).returning();
    const s1 = await recordSignupConversion(db, { organizationId: org.id, productId: product.id, leadId: lead.id });
    const s2 = await recordSignupConversion(db, { organizationId: org.id, productId: product.id, leadId: lead.id });
    expect(s1.duplicate).toBe(false);
    expect(s2).toEqual({ id: s1.id, duplicate: true });

    const r = await revenueReport(db, org.id, { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) });
    const usd = r.totals.filter((t) => t.currency === "USD").reduce((a, t) => a + t.valueMicros, 0);
    expect(usd).toBe(70_000_000);
    expect(r.totals.find((t) => t.currency === "EUR")?.valueMicros).toBe(40_000_000);
    const un = r.byChannel.find((x) => x.label === "Unattributed")!;
    expect(un.values.USD).toBe(70_000_000);
    expect(un.count).toBe(3); // 2 purchases + signup; refund not counted
  });
});
