import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { conversions, experiments, leads, pages, products, trafficDaily } from "@/db/schema";
import { createTestDb, makeOrg } from "./db";
import { jsonLdString, renderMarkdown } from "@/server/site/markdown";
import { loadPublishedCandidates, pickVariant, resolvePageForRequest, listSitemapEntries } from "@/server/site/pages";
import { MAX_HITS_PER_MINUTE, countVisit, detectSource, isBot, registrableDomain, resetHitLimits } from "@/server/site/traffic";
import { contrastRatio, resolveTheme } from "@/server/site/theme";

let db: Db;
let close: () => Promise<void>;

vi.mock("@/db", async (orig) => ({ ...(await orig<typeof import("@/db")>()), getDb: async () => db, getSystemDb: async () => db }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: () => {}, notFound: () => {} }));
vi.mock("@/server/auth", () => ({ requestMeta: async () => ({ ip: "203.0.113.9", userAgent: "t" }), requireSession: async () => ({}) }));

let orgId: number;
let productId: number;
let otherProductId: number;
let n = 0;

async function addPage(over: Partial<typeof pages.$inferInsert> = {}, pid = productId) {
  const [row] = await db
    .insert(pages)
    .values({ organizationId: orgId, productId: pid, kind: "article", slug: `p-${n++}`, title: "T", status: "published", ...over })
    .returning();
  return row!;
}

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  const org = await makeOrg(db);
  orgId = org.id;
  [{ id: productId }] = await db.insert(products).values({ organizationId: orgId, name: "A", slug: "prod-a" }).returning({ id: products.id });
  [{ id: otherProductId }] = await db.insert(products).values({ organizationId: orgId, name: "B", slug: "prod-b" }).returning({ id: products.id });
});
afterAll(() => close());
beforeEach(() => resetHitLimits());

describe("markdown", () => {
  it("escapes raw HTML and scripts", () => {
    const html = renderMarkdown('Hello <script>alert(1)</script> <img src=x onerror=alert(1)>\n\n# <b>Head</b>');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("<h2>");
  });
  it("drops javascript: and data: URLs but keeps text", () => {
    const html = renderMarkdown("[click](javascript:alert(1)) [d](data:text/html,x) [ok](https://example.com/a?b=1&c=2) [rel](/p/x/y)");
    expect(html).not.toMatch(/javascript:|data:/i);
    expect(html).toContain('<a href="https://example.com/a?b=1&amp;c=2" rel="nofollow noopener noreferrer">ok</a>');
    expect(html).toContain('<a href="/p/x/y">rel</a>');
    expect(html).not.toContain("target=");
  });
  it("does not let quotes break out of attributes", () => {
    const html = renderMarkdown('[x](https://e.com/"onmouseover="alert(1))');
    expect(html).not.toMatch(/onmouseover="/);
  });
  it("renders lists, code, tables and emphasis", () => {
    const html = renderMarkdown("- a\n- **b**\n\n1. x\n2. y\n\n```\n<b>code</b>\n```\n\n| h1 | h2 |\n|---|---|\n| 1 | *2* |");
    expect(html).toContain("<ul><li>a</li><li><strong>b</strong></li></ul>");
    expect(html).toContain("<ol>");
    expect(html).toContain("<pre><code>&lt;b&gt;code&lt;/b&gt;</code></pre>");
    expect(html).toContain("<table>");
    expect(html).toContain("<em>2</em>");
  });
});

describe("json-ld", () => {
  it("escapes < so the script tag cannot be closed", () => {
    const s = jsonLdString({ "@type": "Article", headline: "</script><script>alert(1)</script>" });
    expect(s).not.toContain("<");
    expect(JSON.parse(s).headline).toBe("</script><script>alert(1)</script>");
  });
});

describe("theme", () => {
  it("falls back when colours are invalid or low contrast", () => {
    expect(resolveTheme({ primary: "red; background:url(x)" }).primary).toBe("#0f766e");
    const t = resolveTheme({ primary: "#777777", background: "#ffffff" });
    expect(contrastRatio(t.link, t.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(t.primary, t.onPrimary)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("page loading", () => {
  it("never serves drafts, review, archived, rejected or failed-verification pages", async () => {
    for (const status of ["draft", "review", "approved", "archived", "rejected"] as const) {
      const p = await addPage({ status });
      expect(await loadPublishedCandidates(db, productId, p.slug)).toHaveLength(0);
    }
    const failed = await addPage({
      verification: { passed: false, checkedAt: "", facts: [], originality: { maxOverlapPct: 0, against: "", passed: true }, quality: { words: 0, headings: 0, issues: [], passed: true }, compliance: { issues: [], passed: true } },
    });
    expect(await loadPublishedCandidates(db, productId, failed.slug)).toHaveLength(0);
    const ok = await addPage();
    expect(await loadPublishedCandidates(db, productId, ok.slug)).toHaveLength(1);
    expect(await loadPublishedCandidates(db, otherProductId, ok.slug)).toHaveLength(0);
  });
  it("sitemap lists only published pages", async () => {
    const pub = await addPage({ slug: "sitemap-pub" });
    const draft = await addPage({ slug: "sitemap-draft", status: "draft" });
    const urls = (await listSitemapEntries(db)).map((e) => e.url);
    expect(urls.some((u) => u.endsWith(`/p/prod-a/${pub.slug}`))).toBe(true);
    expect(urls.some((u) => u.endsWith(draft.slug))).toBe(false);
  });
});

describe("landing experiments", () => {
  it("serves variants only while the experiment runs and picks per random", async () => {
    const [exp] = await db
      .insert(experiments)
      .values({ organizationId: orgId, productId, hypothesis: "h", metric: "signup", kind: "landing", status: "running" })
      .returning();
    const slug = "lp-exp";
    const control = await addPage({ slug, kind: "landing", variantKey: "" });
    const variant = await addPage({ slug, kind: "landing", variantKey: "b", experimentId: exp!.id });
    const a = await resolvePageForRequest(db, productId, slug, () => 0.1);
    const b = await resolvePageForRequest(db, productId, slug, () => 0.9);
    expect(a?.page.id).toBe(control.id);
    expect(b?.page.id).toBe(variant.id);
    expect(b?.variantKey).toBe("b");
    await db.update(experiments).set({ status: "concluded" }).where(eq(experiments.id, exp!.id));
    const after = await resolvePageForRequest(db, productId, slug, () => 0.9);
    expect(after?.page.id).toBe(control.id);
    expect(pickVariant([], () => 0.5)).toBeUndefined();
  });
  it("counts the visit under the served variant", async () => {
    await countVisit(db, { organizationId: orgId, productId, path: "lp-exp", pageId: 7, variantKey: "b", userAgent: "Mozilla/5.0" });
    const [row] = await db.select().from(trafficDaily).where(eq(trafficDaily.variantKey, "b"));
    expect(row).toMatchObject({ path: "lp-exp", pageId: 7, variantKey: "b", origin: "aura", visits: 1 });
  });
});

describe("traffic", () => {
  const base = { organizationId: 0, productId: 0, path: "post", pageId: 1, variantKey: "", userAgent: "Mozilla/5.0 Firefox" };
  it("detects sources", () => {
    expect(detectSource({ utm_source: "Newsletter", utm_medium: "Email", utm_campaign: "Dec" }, "https://x.com/")).toEqual({ source: "newsletter", medium: "email", campaign: "dec" });
    expect(detectSource({}, "https://news.ycombinator.com/item?id=1", "aura.test")).toEqual({ source: "ycombinator.com", medium: "referral", campaign: "" });
    expect(detectSource({}, null).source).toBe("direct");
    expect(detectSource({}, "https://aura.test/p/x", "aura.test").source).toBe("direct");
    expect(registrableDomain("www.google.co.uk")).toBe("google.co.uk");
  });
  it("filters bots, HEAD and prefetch", async () => {
    expect(isBot("Googlebot/2.1")).toBe(true);
    expect(isBot("Slackbot-LinkExpanding link preview")).toBe(true);
    expect(isBot("Mozilla/5.0 Firefox")).toBe(false);
    const p = { ...base, organizationId: orgId, productId, path: "bots" };
    expect(await countVisit(db, { ...p, userAgent: "Googlebot" })).toBe(false);
    expect(await countVisit(db, { ...p, method: "HEAD" })).toBe(false);
    expect(await countVisit(db, { ...p, prefetch: true })).toBe(false);
    expect(await db.select().from(trafficDaily).where(eq(trafficDaily.path, "bots"))).toHaveLength(0);
  });
  it("increments and splits by source; rate-limits floods", async () => {
    const p = { ...base, organizationId: orgId, productId, path: "count" };
    await countVisit(db, p);
    await countVisit(db, p);
    await countVisit(db, { ...p, query: { utm_source: "x" } });
    await countVisit(db, { ...p, referer: "https://www.reddit.com/r/a" });
    const rows = await db.select().from(trafficDaily).where(eq(trafficDaily.path, "count"));
    const by = Object.fromEntries(rows.map((r) => [r.source, r.visits]));
    expect(by).toMatchObject({ direct: 2, x: 1, "reddit.com": 1 });
    resetHitLimits();
    const q = { ...p, path: "flood" };
    let counted = 0;
    for (let i = 0; i < MAX_HITS_PER_MINUTE + 20; i++) if (await countVisit(db, q)) counted++;
    expect(counted).toBe(MAX_HITS_PER_MINUTE);
  }, 60_000);
});

describe("signup with a page id", () => {
  const form = (o: Record<string, string>) => {
    const f = new FormData();
    f.set("email", `${Math.random().toString(36).slice(2)}@example.com`);
    f.set("consent", "on");
    for (const [k, v] of Object.entries(o)) f.set(k, v);
    return f;
  };
  it("rejects a page of another product or an unpublished page", async () => {
    const { signup } = await import("@/app/actions");
    const foreign = await addPage({}, otherProductId);
    const draft = await addPage({ status: "draft" });
    expect((await signup("prod-a", null, form({ page_id: String(foreign.id) })))?.ok).toBe(false);
    expect((await signup("prod-a", null, form({ page_id: String(draft.id) })))?.ok).toBe(false);
    expect(await db.select().from(leads).where(eq(leads.productId, productId))).toHaveLength(0);
  });
  it("records pageId and variant on the conversion", async () => {
    const { signup } = await import("@/app/actions");
    const pg = await addPage({ variantKey: "v2" });
    const res = await signup("prod-a", null, form({ page_id: String(pg.id), variant: "forged" }));
    expect(res?.ok).toBe(true);
    const [c] = await db.select().from(conversions).where(eq(conversions.pageId, pg.id));
    expect(c?.note).toBe("variant:v2");
  });
});
