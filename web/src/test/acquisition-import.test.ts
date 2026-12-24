import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { businesses } from "@/db/schema";

const m = vi.hoisted(() => ({ runAI: vi.fn(), fetchJson: vi.fn(), fetchSite: vi.fn(), safeFetch: vi.fn() }));
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => m.runAI(...a) }));
vi.mock("@/server/research/http", async (orig) => ({ ...(await orig<typeof import("@/server/research/http")>()), researchFetchJson: (...a: unknown[]) => m.fetchJson(...a) }));
vi.mock("@/server/acquisition/web", () => ({ fetchSitePage: (...a: unknown[]) => m.fetchSite(...a) }));
vi.mock("@/server/research/robots", () => ({ robotsAllows: async () => true }));
vi.mock("@/server/safe-fetch", async (orig) => ({ ...(await orig<typeof import("@/server/safe-fetch")>()), safeFetch: (...a: unknown[]) => m.safeFetch(...a) }));

import { acceptContactHint, parseImport, toCandidate, verifyImportedEvidence } from "@/server/acquisition/import";
import { runBusinessDiscovery } from "@/server/acquisition/discover";

process.env.AURA_POLITE_DELAY_MS = "0";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await createTestDb()));
afterAll(async () => close());

const PAGES: Record<string, string> = {
  "https://news.example.com/city-leaves-outlook": "<html><body><p>The city council will move all staff mailboxes from Outlook to Thunderbird next year.</p></body></html>",
  "https://city.example.org/press": '<html><body>Press enquiries: <a href="mailto:press@city.example.org">press@city.example.org</a></body></html>',
  "https://city.example.org/contact": "<html><body><form><textarea></textarea></form></body></html>",
};
const html = (url: string) => PAGES[url];

beforeEach(() => {
  vi.clearAllMocks();
  m.safeFetch.mockImplementation(async (url: string) => (html(url) ? { status: 200, url, text: html(url), contentType: "text/html" } : { status: 404, url, text: "", contentType: "text/html" }));
});

const row = (over: Record<string, unknown> = {}) => ({
  name: "Example City",
  website: "https://www.city.example.org/",
  industry: "Local government",
  country: "Denmark",
  kind: "customer",
  evidence: [
    { url: "https://news.example.com/city-leaves-outlook", quote: "move all staff mailboxes from Outlook to Thunderbird", source: "Example News", date: "2026-10-01" },
    { url: "https://news.example.com/city-leaves-outlook", quote: "the mayor said Outlook costs too much", source: "Example News" },
  ],
  contactChannel: "press@city.example.org",
  contactType: "role_email",
  contactSourceUrl: "https://city.example.org/press",
  ...over,
});

describe("research import parsing", () => {
  it("accepts an array or a wrapped array, skips invalid rows and duplicate hosts", () => {
    const text = JSON.stringify({ items: [row(), row({ name: "Same host" }), { name: "No site" }, row({ website: "https://other.example.net" })] });
    const r = parseImport(text);
    expect(r.records.map((x) => x.name)).toEqual(["Example City", "Example City"]);
    expect(r.records[1]!.website).toBe("https://other.example.net");
    expect(r.skipped).toHaveLength(1);
    expect(() => parseImport("not json")).toThrow(/valid JSON/);
  });

  it("maps to a candidate with an ISO country and keeps the contact only as a hint", () => {
    const c = toCandidate(parseImport(JSON.stringify([row()])).records[0]!);
    expect(c.country).toBe("DK");
    expect(c.discoveredBy).toBe("research import");
    expect(c.contactHint).toEqual({ channel: "press@city.example.org", type: "role_email", sourceUrl: "https://city.example.org/press" });
  });
});

describe("research import verification", () => {
  it("keeps only quotes found verbatim on their cited page", async () => {
    const c = toCandidate(parseImport(JSON.stringify([row()])).records[0]!);
    const v = await verifyImportedEvidence(c.evidence);
    expect(v.kept.map((e) => e.quote)).toEqual(["move all staff mailboxes from Outlook to Thunderbird"]);
    expect(v.dropped).toBe(1);
  });

  it("accepts a role address only when it is on the organisation's domain and on the cited page", async () => {
    const host = "city.example.org";
    expect(await acceptContactHint({ channel: "press@city.example.org", type: "role_email", sourceUrl: "https://city.example.org/press" }, host)).toEqual({ contactChannel: "press@city.example.org", contactType: "role_email" });
    expect(await acceptContactHint({ channel: "jane.doe@city.example.org", type: "role_email", sourceUrl: "https://city.example.org/press" }, host)).toBeNull();
    expect(await acceptContactHint({ channel: "info@city.example.org", type: "role_email", sourceUrl: "https://city.example.org/press" }, host)).toBeNull();
    expect(await acceptContactHint({ channel: "press@city.example.org", type: "role_email", sourceUrl: "https://elsewhere.example.com/press" }, host)).toBeNull();
    expect(await acceptContactHint({ channel: "press@gmail.com", type: "role_email", sourceUrl: "https://city.example.org/press" }, host)).toBeNull();
    expect(await acceptContactHint({ channel: "https://city.example.org/contact", type: "contact_form", sourceUrl: "" }, host)).toEqual({ contactChannel: "https://city.example.org/contact", contactType: "contact_form" });
    expect(await acceptContactHint({ channel: "https://forms.example.com/x", type: "contact_form", sourceUrl: "" }, host)).toBeNull();
  });

  it("runs imported organisations through qualification without querying other sources", async () => {
    const org = await makeOrg(db, { autonomyLevel: 2 });
    const product = await makeProduct(db, org.id, { name: "MailBridge", description: "Converts Outlook data for Thunderbird." });
    m.fetchSite.mockImplementation(async (url: string) => (/contact|about/.test(url) ? null : { url: "https://city.example.org/", html: "<html><body>Welcome</body></html>", text: "Welcome to the city.", fetchedAt: new Date() }));
    const s = (value: number) => ({ value, reason: "reason" });
    m.runAI.mockResolvedValue({ ok: true, data: { relevance: s(80), need: s(70), intent: s(40), industry: s(80), value: s(60), conversion: s(50), approach: "Offer a pilot.", quotes: [] }, text: "", model: "m", provider: "p", costMicros: 1 });

    const candidates = parseImport(JSON.stringify([row()])).records.map(toCandidate);
    const r = await runBusinessDiscovery(db, { organizationId: org.id, productId: product.id, imported: candidates });
    expect(r.created).toBe(1);
    expect(m.fetchJson).not.toHaveBeenCalled();
    const [b] = await db.select().from(businesses).where(eq(businesses.organizationId, org.id));
    expect(b!.discoveredBy).toBe("research import");
    expect(b!.contactChannel).toBe("press@city.example.org");
    expect(b!.contactType).toBe("role_email");
    expect(b!.evidence.map((e) => e.quote)).toEqual(["move all staff mailboxes from Outlook to Thunderbird"]);
    expect(b!.verification).toBe("unverified");
  });

  it("auto-verifies at level 5 when a research quote was confirmed on its source page", async () => {
    const org = await makeOrg(db, { autonomyLevel: 5 });
    const product = await makeProduct(db, org.id, { name: "MailBridge" });
    m.fetchSite.mockImplementation(async (url: string) => (/contact|about/.test(url) ? null : { url: "https://city.example.org/", html: "<html></html>", text: "Welcome.", fetchedAt: new Date() }));
    const s = (value: number) => ({ value, reason: "reason" });
    m.runAI.mockResolvedValue({ ok: true, data: { relevance: s(80), need: s(70), intent: s(40), industry: s(80), value: s(60), conversion: s(50), approach: "Offer a pilot.", quotes: [] }, text: "", model: "m", provider: "p", costMicros: 1 });
    const confirmed = parseImport(JSON.stringify([row()])).records.map(toCandidate);
    const invented = parseImport(JSON.stringify([row({ website: "https://other.example.net", evidence: [{ url: "https://news.example.com/city-leaves-outlook", quote: "a quote that is not on the page" }] })])).records.map(toCandidate);
    await runBusinessDiscovery(db, { organizationId: org.id, productId: product.id, imported: [...confirmed, ...invented] });
    const rows = await db.select().from(businesses).where(eq(businesses.organizationId, org.id));
    expect(rows.find((b) => b.dedupeKey === "city.example.org")!.verification).toBe("verified");
    expect(rows.find((b) => b.dedupeKey === "other.example.net")!.verification).toBe("unverified");
  });
});
