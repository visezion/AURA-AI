import crypto from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { competitors, connectors, decisions, keywords, pages, type Page, type Product } from "@/db/schema";
import { encryptSecret } from "@/server/crypto";
import { createTestDb, makeOrg, makeProduct } from "./db";

vi.mock("@/server/ai/gateway", () => ({ runAI: vi.fn() }));

import { runAI } from "@/server/ai/gateway";
import { runContentEngine, publishPage, refreshInternalLinks, buildJsonLd, verifyPage, makeTar } from "@/server/publishing";
import { signWebhook, verifyWebhookSignature } from "@/server/connectors/webhook";
import { clusterKeywords } from "@/server/publishing/seo-utils";
import { applyRowsToSignals } from "@/server/publishing/search-performance";
import { checkConnector } from "@/server/connectors/registry";

const ai = vi.mocked(runAI);
const okAi = (data: unknown) => ({ ok: true as const, data, text: "", model: "m", provider: "p", costMicros: 1 });

let db: Db;
let close: () => Promise<void>;
let orgId: number;
let product: Product;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => close());
afterEach(() => vi.unstubAllGlobals());
beforeEach(async () => {
  vi.resetAllMocks();
  const org = await makeOrg(db);
  orgId = org.id;
  product = await makeProduct(db, orgId, {
    name: "Pingly",
    tagline: "Uptime monitoring for small teams",
    description: "Pingly watches your websites and alerts you when they go down. It checks every site on a schedule you choose.",
    url: "https://pingly.example",
  });
});

/** Distinct, natural-looking filler so shingles never repeat and no keyword is stuffed. */
const filler = (n: number, tag = "a") =>
  Array.from({ length: n }, (_, i) => `Paragraph ${tag}${i} covers a separate topic${tag}${i} where careful teams review alert${tag}${i} routines and write down what changed after every incident review.`).join("\n\n");
const goodBody = (extra = "") => `## Why it matters\n\n${filler(18, "x")}\n\n## How to start\n\n${filler(12, "y")}\n\n## What to review\n\n${filler(12, "z")}\n\n${extra}`;
const faqs = Array.from({ length: 4 }, (_, i) => ({ q: `Question ${i}?`, a: `Answer number ${i} explained in plain words.` }));

/** The model says every claim is supported unless told otherwise. */
function aiSupports(claims: { claim: string; status: "supported" | "unsupported" }[] = []) {
  ai.mockImplementation((async (_db: unknown, call: { purpose: string }) => {
    if (call.purpose.startsWith("Fact-check")) return okAi({ claims });
    if (call.purpose.startsWith("Remove")) return okAi({ body: "", faq: [], blocks: [] });
    throw new Error(`unexpected ${call.purpose}`);
  }) as never);
}

async function makePage(over: Partial<Page> = {}) {
  const [p] = await db
    .insert(pages)
    .values({
      organizationId: orgId,
      productId: product.id,
      kind: "article",
      slug: `page-${Math.random().toString(36).slice(2, 8)}`,
      title: "Monitoring basics",
      metaDescription: "How teams keep watch over their websites.",
      keyword: "website monitoring",
      body: goodBody(),
      faq: faqs,
      ...over,
    })
    .returning();
  return p;
}

describe("verification", () => {
  it("passes a clean, supported article", async () => {
    aiSupports([{ claim: "Pingly alerts you when sites go down", status: "supported" }]);
    const v = await verifyPage(db, await makePage());
    expect(v.quality.issues).toEqual([]);
    expect(v.passed).toBe(true);
  });

  it("fails on numbers that no fact contains, even when the model said supported", async () => {
    aiSupports();
    const v = await verifyPage(db, await makePage({ body: goodBody("Pingly makes sites 40% faster and costs $19 a month.") }));
    expect(v.passed).toBe(false);
    expect(v.facts.filter((f) => f.status === "unsupported").map((f) => f.claim).join(" ")).toMatch(/40%/);
  });

  it("fails closed when the fact check cannot run", async () => {
    ai.mockResolvedValue({ ok: false, reason: "not_configured", message: "none", costMicros: 0 });
    const v = await verifyPage(db, await makePage());
    expect(v.passed).toBe(false);
    expect(v.compliance.issues.join(" ")).toMatch(/could not run/);
  });

  it("removes unsupported claims with a second edit, otherwise fails", async () => {
    const claim = "Pingly was named the fastest tool in its class";
    const page = await makePage({ body: goodBody(claim) });
    ai.mockImplementation((async (_d: unknown, call: { purpose: string }) =>
      call.purpose.startsWith("Fact-check")
        ? okAi({ claims: [{ claim, status: "unsupported" }] })
        : okAi({ body: goodBody("Teams write down what they learn."), faq: faqs, blocks: [] })) as never);
    const v = await verifyPage(db, page);
    expect(v.facts[0]?.status).toBe("removed");
    expect(v.passed).toBe(true);
    // The edit leaves the claim in: the page fails.
    ai.mockImplementation((async (_d: unknown, call: { purpose: string }) =>
      call.purpose.startsWith("Fact-check") ? okAi({ claims: [{ claim, status: "unsupported" }] }) : okAi({ body: page.body, faq: faqs, blocks: [] })) as never);
    expect((await verifyPage(db, page)).passed).toBe(false);
  });

  it("fails when more than 15% of 8-word shingles come from a source", async () => {
    aiSupports();
    const { evidence } = await import("@/db/schema");
    const copied = filler(12, "c");
    const [ev] = await db.insert(evidence).values({ organizationId: orgId, source: "web", url: "https://other.example/post", title: "Other", excerpt: copied, contentHash: "h1" }).returning();
    const page = await makePage({ body: goodBody(copied), sources: [{ type: "evidence", id: ev.id }] });
    const v = await verifyPage(db, page);
    expect(v.originality.maxOverlapPct).toBeGreaterThan(15);
    expect(v.originality.passed).toBe(false);
    expect(v.passed).toBe(false);
  });

  it("fails on missing sections, too few words and placeholders", async () => {
    aiSupports();
    const v = await verifyPage(db, await makePage({ body: "## Only one\n\nShort text [insert details] here.", faq: [] }));
    expect(v.quality.passed).toBe(false);
    expect(v.quality.issues.join(" ")).toMatch(/Too short/);
    expect(v.quality.issues.join(" ")).toMatch(/H2/);
    expect(v.quality.issues.join(" ")).toMatch(/placeholder/i);
    const faq = await verifyPage(db, await makePage({ kind: "faq", body: "", faq: faqs.slice(0, 2) }));
    expect(faq.quality.issues.join(" ")).toMatch(/at least 4/);
  });

  it("flags keyword stuffing", async () => {
    aiSupports();
    const v = await verifyPage(db, await makePage({ keyword: "uptime", body: goodBody("uptime uptime uptime uptime ".repeat(80)) }));
    expect(v.quality.issues.join(" ")).toMatch(/stuffing/);
  });

  it("rejects testimonial, rating and superlative language", async () => {
    aiSupports();
    const v = await verifyPage(db, await makePage({ body: goodBody('Trusted by teams everywhere. "It changed our work" - Jane. Rated 5 stars, the best tool.') }));
    expect(v.compliance.passed).toBe(false);
    expect(v.compliance.issues.join(" ")).toMatch(/Testimonial/);
    expect(v.compliance.issues.join(" ")).toMatch(/superlative/i);
  });

  it("refuses a comparison that names a competitor without quotes, or says something negative about one", async () => {
    aiSupports();
    const [c] = await db.insert(competitors).values({ organizationId: orgId, productId: product.id, name: "Watchly", status: "confirmed" }).returning();
    const page = await makePage({ kind: "comparison", body: goodBody("Watchly lacks alerting."), sources: [{ type: "competitor", id: c.id }] });
    const v = await verifyPage(db, page);
    expect(v.passed).toBe(false);
    expect(v.compliance.issues.join(" ")).toMatch(/fewer than 2 quoted/);
    expect(v.compliance.issues.join(" ")).toMatch(/Negative statement about Watchly/);
  });
});

describe("runContentEngine", () => {
  it("writes no comparison page for a competitor without quotes, and caps drafts at 3", async () => {
    await db.insert(competitors).values({ organizationId: orgId, productId: product.id, name: "Watchly", status: "confirmed" });
    for (let i = 0; i < 5; i++) await db.insert(keywords).values({ organizationId: orgId, productId: product.id, keyword: `uptime topic ${i}`, status: "target", score: 50 - i });
    ai.mockImplementation((async (_d: unknown, call: { purpose: string }) => {
      if (call.purpose.startsWith("Draft")) return okAi({ title: `Title ${call.purpose.length}${Math.random()}`.slice(0, 40), slug: "", metaDescription: "A helpful description that explains the page well.", body: goodBody(), faq: faqs });
      return okAi({ claims: [] });
    }) as never);
    const res = await runContentEngine(db, { organizationId: orgId, productId: product.id });
    const rows = await db.select().from(pages).where(eq(pages.productId, product.id));
    expect(res.created).toBe(3);
    expect(rows).toHaveLength(3);
    expect(rows.some((p) => p.kind === "comparison" || p.kind === "alternative")).toBe(false);
    expect(rows.every((p) => p.status === "review" && p.verification?.passed)).toBe(true);
  });

  it("blocks without writing when AI is unavailable", async () => {
    await db.insert(keywords).values({ organizationId: orgId, productId: product.id, keyword: "uptime", status: "target", score: 10 });
    ai.mockResolvedValue({ ok: false, reason: "not_configured", message: "none", costMicros: 0 });
    const res = await runContentEngine(db, { organizationId: orgId, productId: product.id });
    expect(res.created).toBe(0);
    expect(await db.select().from(pages).where(eq(pages.productId, product.id))).toHaveLength(0);
  });
});

describe("publishPage", () => {
  const verified = (extra: Partial<Page> = {}): Partial<Page> => ({
    status: "review",
    verification: { passed: true, checkedAt: new Date().toISOString(), facts: [], originality: { maxOverlapPct: 0, against: "", passed: true }, quality: { words: 900, headings: 3, issues: [], passed: true }, compliance: { issues: [], passed: true } },
    ...extra,
  });
  const autopilotOrg = async (level: number) => db.update((await import("@/db/schema")).organizations).set({ autonomyLevel: level }).where(eq((await import("@/db/schema")).organizations.id, orgId));

  it("refuses an unverified page", async () => {
    const p = await makePage({ status: "review" });
    const r = await publishPage(db, orgId, p.id, "autopilot");
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toMatch(/verification/);
  });

  it("autopilot needs policy allow; approval and deny both refuse and record a decision", async () => {
    const p = await makePage(verified());
    const r = await publishPage(db, orgId, p.id, "autopilot"); // default level 2 => approval
    expect(r).toMatchObject({ ok: false, needsApproval: true });
    await db.update((await import("@/db/schema")).organizations).set({ emergencyStop: true }).where(eq((await import("@/db/schema")).organizations.id, orgId));
    const d = await publishPage(db, orgId, p.id, "user:1");
    expect(d.ok).toBe(false);
    const log = await db.select().from(decisions).where(eq(decisions.organizationId, orgId));
    expect(log.map((x) => x.policyDecision)).toEqual(expect.arrayContaining(["approval", "deny"]));
    expect((await db.select().from(pages).where(eq(pages.id, p.id)))[0]!.status).toBe("review");
  });

  it("publishes to AURA with policy allow, or after a person's approval", async () => {
    await autopilotOrg(4);
    const a = await makePage(verified({ slug: "alpha" }));
    const r = await publishPage(db, orgId, a.id, "autopilot");
    expect(r).toMatchObject({ ok: true, url: `http://localhost:3000/p/${product.slug}/alpha` });
    const [row] = await db.select().from(pages).where(eq(pages.id, a.id));
    expect(row!.status).toBe("published");
    expect(row!.freshUntil).toBeTruthy();
    expect(row!.jsonLd.length).toBeGreaterThan(0);
    await autopilotOrg(2);
    const b = await makePage(verified({ slug: "beta", status: "approved" }));
    expect((await publishPage(db, orgId, b.id, "autopilot")).ok).toBe(true);
    const c = await makePage(verified({ slug: "gamma" }));
    expect((await publishPage(db, orgId, c.id, "user:7")).ok).toBe(true);
  });

  it("writes a Markdown file with front matter through the GitHub contents API", async () => {
    const [conn] = await db
      .insert(connectors)
      .values({ organizationId: orgId, kind: "github", name: "Site repo", config: { repo: "acme/site", branch: "main", pathPrefix: "content/blog" }, encryptedSecret: encryptSecret(JSON.stringify({ token: "ghp_test" })), status: "operational" })
      .returning();
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        if (!init?.method || init.method === "GET") return new Response("{}", { status: 404 });
        return new Response(JSON.stringify({ content: { sha: "abc", path: "content/blog/gh-page.md", html_url: "https://github.com/acme/site/blob/main/content/blog/gh-page.md" } }), { status: 201 });
      }),
    );
    const p = await makePage(verified({ slug: "gh-page", target: "github", connectorId: conn.id }));
    const r = await publishPage(db, orgId, p.id, "user:1");
    expect(r).toMatchObject({ ok: true, url: "https://github.com/acme/site/blob/main/content/blog/gh-page.md" });
    const put = calls.find((c) => c.init.method === "PUT")!;
    expect(put.url).toBe("https://api.github.com/repos/acme/site/contents/content/blog/gh-page.md");
    const body = JSON.parse(put.init.body as string);
    expect(body).toMatchObject({ message: "AURA: publish gh-page", branch: "main" });
    expect(body.sha).toBeUndefined();
    const file = Buffer.from(body.content, "base64").toString("utf8");
    expect(file.startsWith('---\ntitle: "Monitoring basics"')).toBe(true);
    expect((put.init.headers as Record<string, string>).Authorization).toBe("Bearer ghp_test");
  });

  it("sends the page to a webhook with a valid HMAC signature", async () => {
    const secret = "whsec_test_secret";
    const [conn] = await db
      .insert(connectors)
      .values({ organizationId: orgId, kind: "webhook", name: "Hook", config: { url: "https://example.com/hook" }, encryptedSecret: encryptSecret(JSON.stringify({ secret })), status: "operational" })
      .returning();
    let seen: { body: string; sig: string } | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: unknown, init?: RequestInit) => {
        seen = { body: init!.body as string, sig: (init!.headers as Record<string, string>)["X-Aura-Signature"]! };
        return new Response(JSON.stringify({ url: "https://example.com/blog/hooked" }), { status: 200 });
      }),
    );
    const p = await makePage(verified({ slug: "hooked", target: "webhook", connectorId: conn.id }));
    const r = await publishPage(db, orgId, p.id, "user:1");
    expect(r).toMatchObject({ ok: true, url: "https://example.com/blog/hooked" });
    const { body, sig } = seen!;
    const m = sig.match(/^t=(\d+),v1=([0-9a-f]{64})$/)!;
    expect(m[2]).toBe(crypto.createHmac("sha256", secret).update(`${m[1]}.${body}`).digest("hex"));
    expect(verifyWebhookSignature(secret, body, sig)).toBe(true);
    expect(verifyWebhookSignature("other", body, sig)).toBe(false);
    expect(JSON.parse(body).page.slug).toBe("hooked");
    expect(signWebhook(secret, "x", 1)).toMatch(/^t=1,v1=/);
  });

  it("refuses a non-https webhook address and a connector that is not operational", async () => {
    await db.insert(connectors).values({ organizationId: orgId, kind: "webhook", name: "Bad", config: { url: "http://example.com/hook" }, encryptedSecret: encryptSecret(JSON.stringify({ secret: "s" })), status: "operational" });
    const p = await makePage(verified({ target: "webhook" }));
    const r = await publishPage(db, orgId, p.id, "user:1");
    expect(r.ok).toBe(false);
    const w = await makePage(verified({ target: "wordpress" }));
    const r2 = await publishPage(db, orgId, w.id, "user:1");
    expect(r2.ok === false && r2.reason).toMatch(/No operational wordpress/);
  });
});

describe("internal links, JSON-LD and helpers", () => {
  it("links only to published pages with overlapping topics", async () => {
    const pub = (slug: string, title: string, keyword: string, status: Page["status"] = "published") => makePage({ slug, title, keyword, status, publishedUrl: status === "published" ? `https://x.example/${slug}` : "" });
    const a = await pub("a", "Website uptime monitoring guide", "uptime monitoring");
    const b = await pub("b", "Choosing uptime alerts", "uptime alerts");
    const draft = await pub("c", "Uptime monitoring draft", "uptime monitoring", "draft");
    const review = await pub("d", "Uptime monitoring in review", "uptime monitoring", "review");
    await pub("e", "Gardening tips", "gardening");
    await refreshInternalLinks(db, orgId, product.id);
    const rows = await db.select().from(pages).where(eq(pages.productId, product.id));
    const links = rows.find((r) => r.id === a.id)!.internalLinks;
    expect(links.map((l) => l.pageId)).toEqual([b.id]);
    for (const r of rows) for (const l of r.internalLinks) expect([draft.id, review.id]).not.toContain(l.pageId);
    expect(rows.find((r) => r.id === draft.id)!.internalLinks).toEqual([]);
  });

  it("builds JSON-LD without ratings, reviews or offers", async () => {
    const landing = await makePage({ kind: "landing", faq: faqs });
    const art = await makePage({ kind: "tutorial", faq: faqs });
    for (const p of [landing, art, await makePage({ kind: "faq" })]) {
      const ld = JSON.stringify(buildJsonLd(p, product, "https://x.example/p"));
      expect(ld).not.toMatch(/aggregateRating|review|offers|ratingValue/i);
    }
    const app = buildJsonLd(landing, product, "https://x.example/p")[0]!;
    expect(app["@type"]).toBe("SoftwareApplication");
    expect(app.operatingSystem).toBeUndefined();
    expect(app.applicationCategory).toBeUndefined();
    expect(buildJsonLd(art, product, "")[0]!["@type"]).toBe("TechArticle");
  });

  it("clusters keywords deterministically and maps Search Console rows to keyword signals", () => {
    const { clusters, rest } = clusterKeywords([{ keyword: "uptime monitoring" }, { keyword: "website uptime alerts" }, { keyword: "gardening tools" }]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.label).toBe("uptime");
    expect(rest).toHaveLength(1);
    const m = applyRowsToSignals([{ query: "Uptime Monitoring", page: "https://x/", clicks: 3, impressions: 40, ctr: 0.07, position: 6 }], [{ id: 1, keyword: "uptime monitoring", signals: { matching_items: 2 } }]);
    expect(m.get(1)).toMatchObject({ matching_items: 2, gsc_clicks: 3, gsc_impressions: 40, gsc_position: 6 });
  });

  it("makes a valid tar and does not crash on spec-only connector kinds", async () => {
    const tar = makeTar([{ name: "a.html", content: "<p>hi</p>" }]);
    expect(tar.length % 512).toBe(0);
    expect(tar.subarray(257, 262).toString()).toBe("ustar");
    const [imap] = await db.insert(connectors).values({ organizationId: orgId, kind: "imap", name: "Inbox", config: { host: "imap.example.com", user: "me" }, encryptedSecret: encryptSecret(JSON.stringify({ password: "p" })) }).returning();
    const r = await checkConnector(db, orgId, imap.id);
    expect(r.accountLabel).toMatch(/tested by the inbox sync/);
  });
});
