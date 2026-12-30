import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { businesses, connectors, decisions, inboundMessages, leads, orgPolicies, organizations, outreachMessages, suppressions, type Organization } from "@/db/schema";
import { encryptSecret } from "@/server/crypto";

const m = vi.hoisted(() => ({ runAI: vi.fn(), fetchJson: vi.fn(), fetchSite: vi.fn(), sitemap: vi.fn<(...a: unknown[]) => Promise<string[]>>(async () => []), topics: vi.fn<(...a: unknown[]) => Promise<unknown>>(async () => ({ ok: false, costMicros: 0 })), dns: vi.fn(), imap: vi.fn() }));
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => ((a[1] as { purpose?: string })?.purpose === "prospect research topics" ? m.topics(...a) : m.runAI(...a)) }));
vi.mock("@/server/research/http", async (orig) => ({ ...(await orig<typeof import("@/server/research/http")>()), researchFetchJson: (...a: unknown[]) => m.fetchJson(...a) }));
vi.mock("@/server/acquisition/web", () => ({ fetchSitePage: (...a: unknown[]) => m.fetchSite(...a), fetchSitemapUrls: (...a: unknown[]) => m.sitemap(...a) }));
vi.mock("@/server/acquisition/imap", () => ({ fetchImap: (...a: unknown[]) => m.imap(...a) }));
vi.mock("node:dns/promises", () => ({ resolveTxt: (n: string) => m.dns(n) }));

import { classifyBusinessEmail, extractRoleEmails } from "@/server/acquisition/contacts";
import { runBusinessDiscovery } from "@/server/acquisition/discover";
import { evaluateOutreach, type OutreachFacts } from "@/server/acquisition/evaluate";
import { classifyByRules, processInbound, runInboxSync, type InboxStats } from "@/server/acquisition/inbox";
import { composeBody, buildFooter } from "@/server/acquisition/message";
import { MAX_PROPOSAL_WORDS, MAX_RESEARCH_PER_RUN, nextStep, runOutreachPlanner } from "@/server/acquisition/planner";
import { RESEARCH_METHOD, focusText, needsResearch, newestPostLink, pickNeedLinks, pickResearchLinks, productTerms, readSite, requalify, verifyBrief } from "@/server/acquisition/research";
import { computeReadiness } from "@/server/acquisition/readiness";
import { editOutreachMessage, sendDueOutreach, setOutreachStatus, type MailTransport } from "@/server/acquisition/send";
import { addSuppression, isSuppressed, removeSuppression } from "@/server/acquisition/settings";
import { unsubscribeToken, verifyUnsubscribeToken } from "@/server/acquisition/tokens";
import { findOutreachByToken, unsubscribeOutreach } from "@/server/acquisition/unsubscribe";
import { parseMail, stripQuoted } from "@/server/acquisition/mime";

process.env.AURA_POLITE_DELAY_MS = "0";
process.env.AURA_PUBLIC_URL = "https://aura.example.com";

/** Tuesday 10:00 in New York: inside US business hours, when outreach may be sent. */
const BIZ = new Date("2026-12-29T15:00:00Z");
let db: Db;
let close: () => Promise<void>;

const aiOk = (data: unknown) => ({ ok: true, data, text: "", model: "m", provider: "p", costMicros: 3 });
const aiOff = { ok: false, reason: "not_configured", message: "none", costMicros: 0 };

const GOOD_DNS: Record<string, string[][]> = {
  "send.example.org": [["v=spf1 include:_spf.example.org ~all"]],
  "_dmarc.send.example.org": [["v=DMARC1; p=none"]],
  "google._domainkey.send.example.org": [["v=DKIM1; k=rsa; p=ABC"]],
};
const useDns = (records: Record<string, string[][]>) =>
  m.dns.mockImplementation(async (n: string) => {
    if (records[n]) return records[n];
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  });

const READY_SETTINGS = {
  enabled: true,
  senderName: "Ada Sender",
  postalAddress: "1 Main Street, Springfield 12345, USA",
  dailyLimit: 5,
  confirmedAt: "2026-12-01T00:00:00.000Z",
  checklist: ["b2b_only", "role_only", "opt_out", "laws", "sender"],
};

async function setup(opts: { level?: number; settings?: Record<string, unknown>; smtp?: boolean; allowPolicy?: boolean } = {}) {
  const org = await makeOrg(db, { autonomyLevel: opts.level ?? 2, outreach: { ...READY_SETTINGS, ...(opts.settings ?? {}) } });
  const product = await makeProduct(db, org.id, { name: "Taskly", audience: "universities and municipalities", tagline: "Simple task tracking", url: "https://taskly.example" });
  if (opts.smtp !== false) {
    await db.insert(connectors).values({ organizationId: org.id, kind: "smtp", name: "SMTP", status: "operational", config: { host: "smtp.example.org", port: 587, fromAddress: "ada@send.example.org" } });
  }
  if (opts.allowPolicy) await db.insert(orgPolicies).values({ organizationId: org.id, category: "outreach_email", decision: "allow" });
  return { org, product };
}

let seq = 0;
async function makeBusiness(orgId: number, productId: number, o: Partial<typeof businesses.$inferInsert> = {}) {
  const n = ++seq;
  const [b] = await db
    .insert(businesses)
    .values({
      organizationId: orgId,
      productId,
      name: `Biz ${n}`,
      website: `https://biz${n}.example.com`,
      country: "US",
      contactChannel: `info@biz${n}.example.com`,
      contactType: "role_email",
      score: 80,
      verification: "verified",
      status: "qualified",
      evidence: [{ url: `https://biz${n}.example.com/about`, quote: "We struggle to keep track of tasks across teams.", source: "website" }],
      dedupeKey: `biz${n}.example.com`,
      ...o,
    })
    .returning();
  return b!;
}

async function makeMessage(org: Organization, productId: number, businessId: number, o: Partial<typeof outreachMessages.$inferInsert> = {}) {
  const n = ++seq;
  const [row] = await db
    .insert(outreachMessages)
    .values({ organizationId: org.id, productId, businessId, step: 1, toAddress: `info@biz${n}.example.com`, subject: "Task tracking for your teams", body: "x", idempotencyKey: `t:${n}:${Math.random()}`, ...o })
    .returning();
  const footer = buildFooter({ senderName: "Ada Sender", postalAddress: "1 Main Street, Springfield", website: "https://x.example.com", messageId: row!.id });
  const body = composeBody("Hello, I noticed your team tracks tasks across departments. Taskly is simple task tracking. Would a short reply suit you?", footer);
  const [updated] = await db.update(outreachMessages).set({ body }).where(eq(outreachMessages.id, row!.id)).returning();
  return updated!;
}

const readyReadiness = async () => ({ ready: true, checks: [], senderDomain: "send.example.org", blockers: [] });
function fakeTransport() {
  const sent: Parameters<MailTransport["sendMail"]>[0][] = [];
  return { sent, make: () => ({ sendMail: async (o: Parameters<MailTransport["sendMail"]>[0]) => (sent.push(o), { messageId: o.messageId }) }) as MailTransport };
}
const freshOrg = async (id: number) => (await db.select().from(organizations).where(eq(organizations.id, id)))[0]!;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());
beforeEach(() => {
  m.runAI.mockReset();
  m.fetchJson.mockReset();
  m.fetchSite.mockReset();
  m.dns.mockReset();
  m.imap.mockReset();
  useDns(GOOD_DNS);
});

describe("business contacts", () => {
  it("rejects personal addresses and free-mail, accepts role addresses only on the site's own domain", () => {
    expect(classifyBusinessEmail("john.smith@acme.com", "acme.com").ok).toBe(false);
    expect(classifyBusinessEmail("jsmith@acme.com", "acme.com").ok).toBe(false);
    expect(classifyBusinessEmail("info@gmail.com", "gmail.com").ok).toBe(false);
    expect(classifyBusinessEmail("info@other.com", "acme.com").ok).toBe(false);
    expect(classifyBusinessEmail("info@acme.com", "acme.com")).toEqual({ ok: true, address: "info@acme.com" });
    expect(classifyBusinessEmail("Sales@ACME.com", "www.acme.com")).toEqual({ ok: true, address: "sales@acme.com" });
    const html = '<a href="mailto:jane.doe@acme.com">Jane</a> <a href="mailto:hello@acme.com">Hello</a> info@gmail.com partners@other.org';
    expect(extractRoleEmails(html, "acme.com")).toEqual(["hello@acme.com"]);
  });
});

describe("discovery", () => {
  const home = (extra: string) => ({
    url: "https://uni1.example.edu/",
    html: `<html><body><a href="/contact">Contact</a> ${extra}</body></html>`,
    text: "Our campus struggles to keep track of tasks across departments and projects.",
    fetchedAt: new Date(),
  });

  function wire(siteHtml: string) {
    m.fetchJson.mockImplementation(async (url: string) => {
      if (url.includes("query.wikidata.org")) {
        return { results: { bindings: [{ orgLabel: { value: "Uni One" }, site: { value: "https://www.uni1.example.edu/about" }, cc: { value: "US" } }, { orgLabel: { value: "Q99" }, site: { value: "https://q.example" } }] } };
      }
      return { items: [] };
    });
    m.fetchSite.mockImplementation(async (url: string) => (/contact|about/.test(url) ? null : home(siteHtml)));
    m.runAI.mockImplementation(async (_db: unknown, call: { purpose: string }) => {
      if (call.purpose === "choose organisation kinds") return aiOk({ kinds: ["university"] });
      if (call.purpose.startsWith("qualify")) {
        const s = (value: number) => ({ value, reason: "reason" });
        return aiOk({
          relevance: s(80), need: s(80), intent: s(90), industry: s(80), value: s(70), conversion: s(60), approach: "Offer a pilot.",
          quotes: ["keep track of tasks across departments", "this quote does not exist anywhere on the page"],
        });
      }
      return aiOff;
    });
  }

  it("records a business with a role address, verbatim quotes only, and dedupes on rerun", async () => {
    const { org, product } = await setup({ level: 5 });
    wire('<a href="mailto:jane.doe@uni1.example.edu">Jane</a> <a href="mailto:info@uni1.example.edu">Info</a>');
    const r1 = await runBusinessDiscovery(db, { organizationId: org.id, productId: product.id });
    expect(r1.created).toBe(1);
    const [b] = await db.select().from(businesses).where(eq(businesses.organizationId, org.id));
    expect(b!.dedupeKey).toBe("uni1.example.edu");
    expect(b!.contactType).toBe("role_email");
    expect(b!.contactChannel).toBe("info@uni1.example.edu");
    expect(b!.evidence.map((e) => e.quote)).toEqual(["keep track of tasks across departments"]);
    expect(b!.verification).toBe("verified");
    expect(b!.score).toBeGreaterThan(0);
    const decisionRows = await db.select().from(decisions).where(and(eq(decisions.organizationId, org.id), eq(decisions.action, "business.verify")));
    expect(decisionRows).toHaveLength(1);
    const r2 = await runBusinessDiscovery(db, { organizationId: org.id, productId: product.id });
    expect(r2.created).toBe(0);
    expect(await db.select().from(businesses).where(eq(businesses.organizationId, org.id))).toHaveLength(1);
  });

  it("never records a personal address as the contact channel and keeps unverified below level 5", async () => {
    const { org, product } = await setup({ level: 2 });
    wire('<a href="mailto:jane.doe@uni1.example.edu">Jane</a>');
    await runBusinessDiscovery(db, { organizationId: org.id, productId: product.id });
    const [b] = await db.select().from(businesses).where(eq(businesses.organizationId, org.id));
    expect(b!.contactType).toBe("none");
    expect(b!.contactChannel).toBe("");
    expect(b!.verification).toBe("unverified");
    expect(b!.status).toBe("new");
  });

  it("gives no AI-based score when there is no evidence", async () => {
    const { org, product } = await setup({ level: 2 });
    wire('<a href="mailto:info@uni1.example.edu">Info</a>');
    m.runAI.mockImplementation(async (_db: unknown, call: { purpose: string }) =>
      call.purpose === "choose organisation kinds"
        ? aiOk({ kinds: ["university"] })
        : aiOk({ relevance: { value: 95, reason: "r" }, need: { value: 95, reason: "r" }, intent: { value: 95, reason: "r" }, industry: { value: 95, reason: "r" }, value: { value: 95, reason: "r" }, conversion: { value: 95, reason: "r" }, quotes: ["not on the page at all, invented"] }),
    );
    await runBusinessDiscovery(db, { organizationId: org.id, productId: product.id });
    const [b] = await db.select().from(businesses).where(eq(businesses.organizationId, org.id));
    expect(b!.evidence).toHaveLength(0);
    expect(b!.qualification.intent!.value).toBeLessThanOrEqual(20);
    expect(b!.score).toBeLessThan(60);
    expect(b!.status).toBe("new");
  });
});

describe("readiness", () => {
  it("passes with everything in place", async () => {
    const { org } = await setup();
    const r = await computeReadiness(db, org);
    expect(r.blockers).toEqual([]);
    expect(r.ready).toBe(true);
    expect(r.checks.find((c) => c.key === "spf")!.detail).toContain("v=spf1");
  });

  it("blocks without a postal address", async () => {
    const { org } = await setup({ settings: { postalAddress: "" } });
    const r = await computeReadiness(db, org);
    expect(r.ready).toBe(false);
    expect(r.checks.find((c) => c.key === "postal_address")!.ok).toBe(false);
  });

  it("blocks when AURA_PUBLIC_URL is not public", async () => {
    const { org } = await setup();
    process.env.AURA_PUBLIC_URL = "http://localhost:3000";
    try {
      const r = await computeReadiness(db, org);
      expect(r.ready).toBe(false);
      expect(r.checks.find((c) => c.key === "public_url")!.ok).toBe(false);
    } finally {
      process.env.AURA_PUBLIC_URL = "https://aura.example.com";
    }
  });

  it("blocks without SPF, and uses the DKIM selector the owner entered", async () => {
    const { org } = await setup();
    useDns({ "_dmarc.send.example.org": [["v=DMARC1; p=none"]], "google._domainkey.send.example.org": [["v=DKIM1; p=A"]] });
    const r = await computeReadiness(db, org);
    expect(r.ready).toBe(false);
    expect(r.checks.find((c) => c.key === "spf")!.ok).toBe(false);
    const custom = await setup({ settings: { dkimSelector: "fancy" } });
    useDns({ ...GOOD_DNS, "google._domainkey.send.example.org": [], "fancy._domainkey.send.example.org": [["v=DKIM1; p=Z"]] });
    const c = (await computeReadiness(db, custom.org)).checks.find((x) => x.key === "dkim")!;
    expect(c.ok).toBe(true);
    expect(c.detail).toContain("fancy");
  });

  it("finds a Zoho Mail DKIM key without the owner naming its selector", async () => {
    const { org } = await setup();
    useDns({ ...GOOD_DNS, "google._domainkey.send.example.org": [], "zmail._domainkey.send.example.org": [["v=DKIM1; k=rsa; p=Z"]] });
    const c = (await computeReadiness(db, org)).checks.find((x) => x.key === "dkim")!;
    expect(c.ok).toBe(true);
    expect(c.detail).toContain("zmail");
  });

  it("blocks without an operational SMTP connector or owner confirmation", async () => {
    const a = await setup({ smtp: false });
    expect((await computeReadiness(db, a.org)).checks.find((c) => c.key === "smtp")!.ok).toBe(false);
    const b = await setup({ settings: { checklist: ["b2b_only"], confirmedAt: undefined } });
    expect((await computeReadiness(db, b.org)).checks.find((c) => c.key === "owner_confirmation")!.ok).toBe(false);
  });
});

describe("evaluateOutreach", () => {
  const base: OutreachFacts = {
    readinessBlockers: [],
    suppressed: false,
    sentLast24h: 0,
    dailyLimit: 5,
    step: 1,
    previousStepSentAt: null,
    businessReplied: false,
    businessActive: true,
    country: "US",
    blockedCountries: ["CA", "DE"],
    recentSends: [],
    subject: "Task tracking for your teams",
    body: "Hello. Visit https://aura.example.com/b/u/abc",
    hasUnsubscribeLink: true,
  };
  const now = new Date("2026-12-24T10:00:00Z");
  const ev = (o: Partial<OutreachFacts>) => evaluateOutreach({ ...base, ...o }, now);

  it("allows a clean message", () => expect(ev({}).decision).toBe("allow"));
  it("blocks when not ready, suppressed, no unsubscribe link or banned wording", () => {
    expect(ev({ readinessBlockers: ["SPF"] }).decision).toBe("block");
    expect(ev({ suppressed: true }).decision).toBe("block");
    expect(ev({ hasUnsubscribeLink: false }).decision).toBe("block");
    expect(ev({ body: "Act now, limited time guarantee!" }).decision).toBe("block");
    expect(ev({ subject: "Re: our chat" }).decision).toBe("block");
  });
  it("defers at the daily limit", () => expect(ev({ sentLast24h: 5 }).decision).toBe("defer"));
  it("blocks blocked and unknown countries", () => {
    expect(ev({ country: "CA" }).decision).toBe("block");
    expect(ev({ country: "de" }).decision).toBe("block");
    expect(ev({ country: "" }).decision).toBe("block");
    expect(ev({ country: "CA", blockedCountries: [] }).decision).toBe("allow");
  });
  it("limits steps to two and waits five days before the follow-up", () => {
    expect(ev({ step: 3, previousStepSentAt: new Date("2026-11-01") }).decision).toBe("block");
    expect(ev({ step: 2, previousStepSentAt: new Date("2026-12-21T10:00:00Z") }).decision).toBe("defer");
    expect(ev({ step: 2, previousStepSentAt: new Date("2026-12-18T10:00:00Z") }).decision).toBe("allow");
    expect(ev({ step: 2, previousStepSentAt: new Date("2026-12-18T10:00:00Z"), businessReplied: true }).decision).toBe("block");
  });
  it("pauses when the bounce rate is above 5% over the last 50 sends", () => {
    const sends = (bounced: number) => Array.from({ length: 50 }, (_, i) => ({ bounced: i < bounced }));
    expect(ev({ recentSends: sends(2) }).pause).toBe(false);
    const r = ev({ recentSends: sends(3) });
    expect(r.pause).toBe(true);
    expect(r.decision).toBe("block");
  });
});

describe("planner", () => {
  const now = new Date("2026-12-24T10:00:00Z");
  it("sends step 2 only after 5 days, unanswered, and never a third", () => {
    expect(nextStep([], "qualified", now)).toBe(1);
    expect(nextStep([], "new", now)).toBeNull();
    const sent = (days: number) => [{ step: 1, status: "sent" as const, sentAt: new Date(now.getTime() - days * 86_400_000) }];
    expect(nextStep(sent(2), "contacted", now)).toBeNull();
    expect(nextStep(sent(6), "contacted", now)).toBe(2);
    expect(nextStep(sent(6), "replied", now)).toBeNull();
    expect(nextStep([{ step: 1, status: "replied" as const, sentAt: new Date("2026-12-01") }], "contacted", now)).toBeNull();
    expect(nextStep([...sent(20), { step: 2, status: "sent" as const, sentAt: new Date("2026-12-10") }], "contacted", now)).toBeNull();
  });

  it("drafts a message with the compliance footer and an unsubscribe link", async () => {
    const { org, product } = await setup({ level: 2 });
    const b = await makeBusiness(org.id, product.id);
    m.runAI.mockResolvedValue(aiOk({ subject: "Task tracking for your teams", body: "Hello, I read that your team keeps track of tasks across teams. I write from Ada Sender about Taskly, simple task tracking. Would you be open to a short reply?" }));
    const r = await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(r.created).toBe(1);
    const [msg] = await db.select().from(outreachMessages).where(eq(outreachMessages.businessId, b.id));
    expect(msg!.status).toBe("draft");
    expect(msg!.idempotencyKey).toBe(`outreach:${b.id}:1`);
    expect(msg!.body).toContain("1 Main Street");
    expect(msg!.body).toContain(`https://aura.example.com/b/u/${unsubscribeToken(msg!.id)}`);
    const again = await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(again.created).toBe(0);
  });

  it("does not draft when outreach is not ready", async () => {
    const { org, product } = await setup({ settings: { postalAddress: "" } });
    await makeBusiness(org.id, product.id);
    const r = await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(r.created).toBe(0);
    expect(r.blocked).toBeTruthy();
    expect(m.runAI).not.toHaveBeenCalled();
  });

  it("rejects drafts that are too long or use banned wording", async () => {
    const { org, product } = await setup({ level: 2 });
    await makeBusiness(org.id, product.id);
    m.runAI.mockResolvedValue(aiOk({ subject: "A guarantee for you", body: `${"word ".repeat(30)}we guarantee results. ${"more ".repeat(100)}` }));
    const r = await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(r.created).toBe(0);
  });

  it("skips businesses in blocked countries and suppressed domains", async () => {
    const { org, product } = await setup({ level: 2 });
    await makeBusiness(org.id, product.id, { country: "DE" });
    const sup = await makeBusiness(org.id, product.id);
    await addSuppression(db, org.id, `@${sup.dedupeKey}`, "manual");
    m.runAI.mockResolvedValue(aiOk({ subject: "Hello there", body: "Hello, I am Ada from Taskly. Would you like to hear more about simple task tracking for teams?" }));
    const r = await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(r.created).toBe(0);
  });
});

describe("unsubscribe", () => {
  it("verifies tokens and rejects forged ones", () => {
    const t = unsubscribeToken(42);
    expect(verifyUnsubscribeToken(t)).toBe(42);
    expect(verifyUnsubscribeToken(t.replace(/.$/, (c) => (c === "a" ? "b" : "a")))).toBeNull();
    expect(verifyUnsubscribeToken(`${(43).toString(36)}.${t.split(".")[1]}`)).toBeNull();
    expect(verifyUnsubscribeToken("garbage")).toBeNull();
  });

  it("suppresses the address at once, cancels pending messages, and is idempotent", async () => {
    const { org, product } = await setup();
    const b = await makeBusiness(org.id, product.id, { status: "contacted" });
    const sent = await makeMessage(org, product.id, b.id, { status: "sent", sentAt: new Date() });
    const pending = await makeMessage(org, product.id, b.id, { step: 2, toAddress: sent.toAddress });
    const token = unsubscribeToken(sent.id);
    expect((await findOutreachByToken(db, token))!.suppressed).toBe(false);
    expect(await unsubscribeOutreach(db, token)).toEqual({ ok: true, address: sent.toAddress });
    expect(await isSuppressed(db, org.id, sent.toAddress)).toBe(true);
    expect((await findOutreachByToken(db, token))!.suppressed).toBe(true);
    expect((await db.select().from(outreachMessages).where(eq(outreachMessages.id, pending.id)))[0]!.status).toBe("cancelled");
    expect((await db.select().from(businesses).where(eq(businesses.id, b.id)))[0]!.status).toBe("not_interested");
    expect((await unsubscribeOutreach(db, token)).ok).toBe(true);
    expect((await unsubscribeOutreach(db, "bad.token")).ok).toBe(false);
  });
});

describe("sendDueOutreach", () => {
  it("below level 5 a message waits for approval, then sends once approved", async () => {
    const { org, product } = await setup({ level: 3 });
    const b = await makeBusiness(org.id, product.id);
    const msg = await makeMessage(org, product.id, b.id);
    const t = fakeTransport();
    const r1 = await sendDueOutreach(db, { now: BIZ, organizationId: org.id, makeTransport: t.make, readiness: readyReadiness });
    expect(r1.sent).toBe(0);
    expect(r1.waitingForApproval).toBe(1);
    expect(t.sent).toHaveLength(0);
    expect(await setOutreachStatus(db, org.id, msg.id, ["draft"], "approved")).toBe(true);
    const r2 = await sendDueOutreach(db, { now: BIZ, organizationId: org.id, makeTransport: t.make, readiness: readyReadiness });
    expect(r2.sent).toBe(1);
    expect(t.sent[0]!.headers["List-Unsubscribe"]).toBe(`<https://aura.example.com/api/b/u/${unsubscribeToken(msg.id)}>`);
    expect(t.sent[0]!.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(t.sent[0]!.messageId).toMatch(/^<.+@send\.example\.org>$/);
    const [row] = await db.select().from(outreachMessages).where(eq(outreachMessages.id, msg.id));
    expect(row!.status).toBe("sent");
    expect(row!.messageId).toBe(t.sent[0]!.messageId);
    expect((await db.select().from(businesses).where(eq(businesses.id, b.id)))[0]!.status).toBe("contacted");
    const again = await sendDueOutreach(db, { now: BIZ, organizationId: org.id, makeTransport: t.make, readiness: readyReadiness });
    expect(again.sent).toBe(0);
    expect(t.sent).toHaveLength(1);
  });

  it("sends nothing when readiness fails", async () => {
    const { org, product } = await setup({ level: 5, allowPolicy: true });
    const b = await makeBusiness(org.id, product.id);
    await makeMessage(org, product.id, b.id);
    const t = fakeTransport();
    const r = await sendDueOutreach(db, { now: BIZ, organizationId: org.id, makeTransport: t.make, readiness: async () => ({ ready: false, checks: [], senderDomain: "", blockers: ["SPF"] }) });
    expect(r.sent).toBe(0);
    expect(t.sent).toHaveLength(0);
  });

  it("level 5 with an allow policy sends on its own and records a decision; suppression blocks", async () => {
    const { org, product } = await setup({ level: 5, allowPolicy: true });
    const ok = await makeBusiness(org.id, product.id);
    const sup = await makeBusiness(org.id, product.id);
    const a = await makeMessage(org, product.id, ok.id);
    const s = await makeMessage(org, product.id, sup.id);
    await addSuppression(db, org.id, s.toAddress, "unsubscribe");
    const t = fakeTransport();
    const r = await sendDueOutreach(db, { now: BIZ, organizationId: org.id, makeTransport: t.make, readiness: readyReadiness });
    expect(r.sent).toBe(1);
    expect(r.blocked).toBe(1);
    expect(t.sent.map((x) => x.to)).toEqual([a.toAddress]);
    expect((await db.select().from(outreachMessages).where(eq(outreachMessages.id, s.id)))[0]!.status).toBe("blocked");
    const acts = (await db.select().from(decisions).where(eq(decisions.organizationId, org.id))).map((d) => d.action);
    expect(acts).toContain("outreach.send");
    expect(acts).toContain("outreach.block");
  });

  it("reaches an approved message behind more than 100 waiting ones", async () => {
    const { org, product } = await setup({ level: 3 });
    const filler = await makeBusiness(org.id, product.id);
    await db.insert(outreachMessages).values(
      Array.from({ length: 105 }, (_, i) => ({ organizationId: org.id, productId: product.id, businessId: filler.id, step: 1, toAddress: `info@filler${i}.example.com`, subject: "s", body: "x", idempotencyKey: `fill:${org.id}:${i}` })),
    );
    const b = await makeBusiness(org.id, product.id);
    const msg = await makeMessage(org, product.id, b.id);
    await setOutreachStatus(db, org.id, msg.id, ["draft"], "approved");
    const t = fakeTransport();
    const r = await sendDueOutreach(db, { now: BIZ, organizationId: org.id, makeTransport: t.make, readiness: readyReadiness });
    expect(t.sent.map((x) => x.to)).toEqual([msg.toAddress]);
    expect(r.sent).toBe(1);
  });

  it("respects the daily limit", async () => {
    const { org, product } = await setup({ level: 5, allowPolicy: true, settings: { dailyLimit: 2 } });
    for (let i = 0; i < 4; i++) {
      const b = await makeBusiness(org.id, product.id);
      await makeMessage(org, product.id, b.id);
    }
    const t = fakeTransport();
    const r = await sendDueOutreach(db, { now: BIZ, organizationId: org.id, makeTransport: t.make, readiness: readyReadiness });
    expect(r.sent).toBe(2);
    expect(r.deferred).toBe(2);
    expect(t.sent).toHaveLength(2);
  });

  it("blocks blocked-country recipients", async () => {
    const { org, product } = await setup({ level: 5, allowPolicy: true });
    const b = await makeBusiness(org.id, product.id, { country: "CA" });
    const msg = await makeMessage(org, product.id, b.id);
    const t = fakeTransport();
    const r = await sendDueOutreach(db, { now: BIZ, organizationId: org.id, makeTransport: t.make, readiness: readyReadiness });
    expect(r.blocked).toBe(1);
    expect((await db.select().from(outreachMessages).where(eq(outreachMessages.id, msg.id)))[0]!.status).toBe("blocked");
  });

  it("each product sends from its own mailbox when it has one; others use the shared one, never another product's", async () => {
    const { org, product } = await setup({ level: 5, allowPolicy: true });
    const own = await makeProduct(db, org.id, { name: "MailBridge", audience: "IT teams", url: "https://mailbridge.example" });
    await db.insert(connectors).values({
      organizationId: org.id,
      kind: "smtp",
      name: "SMTP · MailBridge",
      status: "operational",
      config: { host: "smtp.mailbridge.example", port: 587, fromAddress: "hello@mailbridge.example", fromName: "MailBridge", productId: own.id },
    });
    const third = await makeProduct(db, org.id, { name: "Other", audience: "x" });
    const a = await makeMessage(org, product.id, (await makeBusiness(org.id, product.id)).id);
    const m2 = await makeMessage(org, own.id, (await makeBusiness(org.id, own.id)).id);
    const m3 = await makeMessage(org, third.id, (await makeBusiness(org.id, third.id)).id);
    const made: string[] = [];
    const t = fakeTransport();
    const seen: { productId?: number | null }[] = [];
    const r = await sendDueOutreach(db, {
      now: BIZ,
      organizationId: org.id,
      makeTransport: (row) => (made.push(String(row.config.host)), t.make()),
      readiness: async (_db, _org, productId) => (seen.push({ productId }), { ready: true, checks: [], senderDomain: "", blockers: [] }),
    });
    expect(r.sent).toBe(3);
    const byTo = new Map(t.sent.map((x) => [x.to, x]));
    expect(byTo.get(m2.toAddress)!.from).toEqual({ name: "MailBridge", address: "hello@mailbridge.example" });
    expect(byTo.get(m2.toAddress)!.messageId).toMatch(/@mailbridge\.example>$/);
    // Products without their own mailbox use the shared one with the organisation's sender name.
    expect(byTo.get(a.toAddress)!.from).toEqual({ name: "Ada Sender", address: "ada@send.example.org" });
    expect(byTo.get(m3.toAddress)!.from.address).toBe("ada@send.example.org");
    // Readiness is checked per product, and one transport is built per product.
    expect(seen.map((x) => x.productId).sort()).toEqual([product.id, own.id, third.id].sort());
    expect(made.filter((h) => h === "smtp.mailbridge.example")).toHaveLength(1);
  });

  it("auto-pauses outreach when the bounce rate is above 5%", async () => {
    const { org, product } = await setup({ level: 5, allowPolicy: true });
    const old = await makeBusiness(org.id, product.id, { status: "contacted" });
    for (let i = 0; i < 20; i++) await makeMessage(org, product.id, old.id, { status: i < 3 ? "bounced" : "sent", sentAt: new Date(Date.now() - (30 + i) * 86_400_000) });
    const b = await makeBusiness(org.id, product.id);
    await makeMessage(org, product.id, b.id);
    const t = fakeTransport();
    const r = await sendDueOutreach(db, { now: BIZ, organizationId: org.id, makeTransport: t.make, readiness: readyReadiness });
    expect(r.sent).toBe(0);
    const o = await freshOrg(org.id);
    expect(o.outreach.enabled).toBe(false);
    expect((o.outreach as { pausedReason?: string }).pausedReason).toContain("Bounce rate");
    expect((await db.select().from(decisions).where(and(eq(decisions.organizationId, org.id), eq(decisions.action, "outreach.pause")))).length).toBe(1);
  });
});

describe("inbox", () => {
  const raw = (o: Partial<Parameters<typeof processInbound>[3]> = {}): Parameters<typeof processInbound>[3] => ({
    uid: 1, messageId: `<in-${Math.random()}@x>`, inReplyTo: "", references: [], from: "someone@biz.example.com", subject: "Re: hello", date: new Date(), autoSubmitted: "", precedence: "", contentType: "text/plain", text: "Sounds good, tell me more.", isDsn: false, failedRecipients: [], ...o,
  });
  const stats = (): InboxStats => ({ read: 0, saved: 0, bounces: 0, replies: 0, leads: 0, suppressed: 0 });
  const state = () => ({ aiDown: false, cost: 0, notes: [] as string[] });

  it("classifies DSNs, auto-replies and stop requests by rules", () => {
    const base = { from: "a@b.com", subject: "x", autoSubmitted: "", precedence: "", contentType: "text/plain", text: "hi", isDsn: false };
    expect(classifyByRules({ ...base, isDsn: true })).toBe("bounce");
    expect(classifyByRules({ ...base, from: "mailer-daemon@mx.example.com" })).toBe("bounce");
    expect(classifyByRules({ ...base, subject: "Undeliverable: Task tracking" })).toBe("bounce");
    expect(classifyByRules({ ...base, autoSubmitted: "auto-replied" })).toBe("out_of_office");
    expect(classifyByRules({ ...base, subject: "Out of office until Monday" })).toBe("out_of_office");
    expect(classifyByRules({ ...base, text: "Please unsubscribe me and stop emailing us." })).toBe("unsubscribe");
    expect(classifyByRules(base)).toBeNull();
  });

  it("parses mail bodies, DSN recipients and strips quoted history", () => {
    const mail = ["From: a@b.com", "Subject: Hi", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", "Yes =E2=80=94 please call.", "", "On Mon, 1 Dec 2026, Ada <ada@x.com> wrote:", "> original text"].join("\r\n");
    expect(stripQuoted(parseMail(mail).text)).toBe("Yes — please call.");
    const dsn = ["From: MAILER-DAEMON@x.com", 'Content-Type: multipart/report; report-type=delivery-status; boundary="B"', "", "--B", "Content-Type: text/plain", "", "failed", "--B", "Content-Type: message/delivery-status", "", "Final-Recipient: rfc822; info@gone.example.com", "Action: failed", "--B--"].join("\r\n");
    const p = parseMail(dsn);
    expect(p.isDsn).toBe(true);
    expect(p.failedRecipients).toEqual(["info@gone.example.com"]);
  });

  it("a DSN suppresses the address and marks the outreach bounced", async () => {
    const { org, product } = await setup();
    const b = await makeBusiness(org.id, product.id, { status: "contacted" });
    const out = await makeMessage(org, product.id, b.id, { status: "sent", sentAt: new Date(), messageId: "<abc@send.example.org>" });
    const st = stats();
    await processInbound(db, org, null, raw({ from: "mailer-daemon@mx.example.com", isDsn: true, inReplyTo: "<abc@send.example.org>", text: "failed" }), state(), st);
    expect(st.bounces).toBe(1);
    expect(await isSuppressed(db, org.id, out.toAddress)).toBe(true);
    expect((await db.select().from(suppressions).where(and(eq(suppressions.organizationId, org.id), eq(suppressions.value, out.toAddress))))[0]!.reason).toBe("bounce");
    expect((await db.select().from(outreachMessages).where(eq(outreachMessages.id, out.id)))[0]!.status).toBe("bounced");
    expect(m.runAI).not.toHaveBeenCalled();
  });

  it("an auto-reply is saved without any side effect or AI call", async () => {
    const { org, product } = await setup();
    const b = await makeBusiness(org.id, product.id, { status: "contacted" });
    await makeMessage(org, product.id, b.id, { status: "sent", sentAt: new Date(), messageId: "<ooo@send.example.org>" });
    await processInbound(db, org, null, raw({ inReplyTo: "<ooo@send.example.org>", autoSubmitted: "auto-replied", subject: "Automatic reply" }), state(), stats());
    const [row] = await db.select().from(inboundMessages).where(and(eq(inboundMessages.organizationId, org.id), eq(inboundMessages.subject, "Automatic reply")));
    expect(row!.classification).toBe("out_of_office");
    expect((await db.select().from(businesses).where(eq(businesses.id, b.id)))[0]!.status).toBe("contacted");
    expect(m.runAI).not.toHaveBeenCalled();
  });

  it("an interested reply creates a lead, marks the business replied and stops follow-ups", async () => {
    const { org, product } = await setup();
    const b = await makeBusiness(org.id, product.id, { status: "contacted" });
    const out = await makeMessage(org, product.id, b.id, { status: "sent", sentAt: new Date(), messageId: "<out1@send.example.org>" });
    const follow = await makeMessage(org, product.id, b.id, { step: 2 });
    m.runAI.mockResolvedValue(aiOk({ classification: "interested" }));
    const st = stats();
    await processInbound(db, org, null, raw({ from: "pat@biz.example.com", inReplyTo: "<out1@send.example.org>", text: "Yes, interested. Can we talk Tuesday?" }), state(), st);
    expect(st.leads).toBe(1);
    const [lead] = await db.select().from(leads).where(eq(leads.organizationId, org.id));
    expect(lead!.source).toBe("outreach");
    expect(lead!.consent).toBe(false);
    expect(lead!.email).toBe("pat@biz.example.com");
    expect((await db.select().from(businesses).where(eq(businesses.id, b.id)))[0]!.status).toBe("replied");
    expect((await db.select().from(outreachMessages).where(eq(outreachMessages.id, out.id)))[0]!.status).toBe("replied");
    expect((await db.select().from(outreachMessages).where(eq(outreachMessages.id, follow.id)))[0]!.status).toBe("cancelled");
  });

  it("a not-interested reply suppresses the sender", async () => {
    const { org, product } = await setup();
    const b = await makeBusiness(org.id, product.id, { status: "contacted" });
    await makeMessage(org, product.id, b.id, { status: "sent", sentAt: new Date(), messageId: "<out2@send.example.org>" });
    m.runAI.mockResolvedValue(aiOk({ classification: "not_interested" }));
    await processInbound(db, org, null, raw({ from: "boss@biz.example.com", inReplyTo: "<out2@send.example.org>", text: "No thanks." }), state(), stats());
    expect(await isSuppressed(db, org.id, "boss@biz.example.com")).toBe(true);
    expect((await db.select().from(businesses).where(eq(businesses.id, b.id)))[0]!.status).toBe("not_interested");
  });

  it("is idempotent per Message-ID and does not match another organisation's messages", async () => {
    const a = await setup();
    const other = await setup();
    const ob = await makeBusiness(other.org.id, other.product.id, { status: "contacted" });
    await makeMessage(other.org, other.product.id, ob.id, { status: "sent", sentAt: new Date(), messageId: "<foreign@send.example.org>" });
    m.runAI.mockResolvedValue(aiOk({ classification: "interested" }));
    const mail = raw({ from: "x@unknown.example.net", inReplyTo: "<foreign@send.example.org>" });
    await processInbound(db, a.org, null, mail, state(), stats());
    await processInbound(db, a.org, null, mail, state(), stats());
    const rows = await db.select().from(inboundMessages).where(eq(inboundMessages.organizationId, a.org.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outreachMessageId).toBeNull();
    expect(rows[0]!.businessId).toBeNull();
    expect((await db.select().from(businesses).where(eq(businesses.id, ob.id)))[0]!.status).toBe("contacted");
    expect(await db.select().from(leads).where(eq(leads.organizationId, a.org.id))).toHaveLength(0);
  });

  it("runInboxSync reads through the IMAP connector and stores the cursor", async () => {
    const { org, product } = await setup();
    const [c] = await db
      .insert(connectors)
      .values({ organizationId: org.id, kind: "imap", name: "Inbox", config: { host: "imap.example.org", port: 993, user: "ada", mailbox: "INBOX" }, encryptedSecret: encryptSecret(JSON.stringify({ password: "pw" })) })
      .returning();
    m.imap.mockResolvedValue({ uidValidity: 7, maxUid: 12, messages: [raw({ uid: 12, subject: "Automatic reply", autoSubmitted: "auto-replied" })] });
    const r = await runInboxSync(db, { organizationId: org.id, productId: product.id });
    expect(r.created).toBe(1);
    expect(m.imap.mock.calls[0]![0]).toMatchObject({ host: "imap.example.org", user: "ada", password: "pw", mailbox: "INBOX" });
    const [row] = await db.select().from(connectors).where(eq(connectors.id, c!.id));
    expect(row!.config.syncUid).toBe(12);
    expect(row!.config.syncUidValidity).toBe(7);
    const none = await setup();
    expect((await runInboxSync(db, { organizationId: none.org.id, productId: none.product.id })).blocked).toBeTruthy();
  });
});

describe("tenancy", () => {
  it("helpers cannot touch another organisation's rows", async () => {
    const a = await setup();
    const b = await setup();
    const biz = await makeBusiness(b.org.id, b.product.id);
    const msg = await makeMessage(b.org, b.product.id, biz.id);
    expect(await setOutreachStatus(db, a.org.id, msg.id, ["draft"], "approved")).toBe(false);
    expect(await editOutreachMessage(db, a.org, msg.id, { subject: "Hi there", text: "A long enough replacement text for the message." })).toBe(false);
    await addSuppression(db, b.org.id, "x@y.example.com", "manual");
    const [sup] = await db.select().from(suppressions).where(eq(suppressions.organizationId, b.org.id));
    expect(await removeSuppression(db, a.org.id, sup!.id)).toBe(false);
    expect(await isSuppressed(db, a.org.id, "x@y.example.com")).toBe(false);
    expect((await db.select().from(outreachMessages).where(eq(outreachMessages.id, msg.id)))[0]!.status).toBe("draft");
  });

  it("sending for one organisation never sends another's messages", async () => {
    const a = await setup({ level: 5, allowPolicy: true });
    const b = await setup({ level: 5, allowPolicy: true });
    const bb = await makeBusiness(b.org.id, b.product.id);
    await makeMessage(b.org, b.product.id, bb.id);
    const t = fakeTransport();
    const r = await sendDueOutreach(db, { organizationId: a.org.id, makeTransport: t.make, readiness: readyReadiness });
    expect(r.sent).toBe(0);
    expect(t.sent).toHaveLength(0);
  });
});

describe("prospect research and proposals", () => {
  const page = (url: string, text: string, links: string[] = []) => ({
    url,
    text,
    html: `<html><body>${links.map((l) => `<a href="${l}">x</a>`).join("")}<p>${text}</p></body></html>`,
    fetchedAt: new Date("2026-12-20T00:00:00Z"),
  });

  it("picks one page per useful kind, skipping assets, logins and pages already read", () => {
    const o = "https://acme.example";
    const links = [`${o}/about`, `${o}/services`, `${o}/services/consulting`, `${o}/blog`, `${o}/careers/`, `${o}/pricing`, `${o}/brochure.pdf`, `${o}/login`, `${o}/customers`];
    const picked = pickResearchLinks(links, [`${o}/`, `${o}/about`], 5);
    expect(picked).toEqual([`${o}/services`, `${o}/customers`, `${o}/blog`, `${o}/pricing`, `${o}/careers`]);
    expect(pickResearchLinks(links, [], 2)).toHaveLength(2);
  });

  it("finds the newest post under a blog index", () => {
    const o = "https://acme.example";
    const idx = page(`${o}/blog`, "Blog", [`${o}/blog/page/2`, `${o}/blog/we-are-hiring-engineers`, `${o}/blog/older-post`]);
    expect(newestPostLink(idx, o, [`${o}/blog`])).toBe(`${o}/blog/we-are-hiring-engineers`);
  });

  it("keeps only signals and pain points whose quote is on the cited site", () => {
    const pages = [page("https://acme.example/careers", "We are hiring three project managers to coordinate our growing teams.")];
    const brief = verifyBrief(
      {
        summary: "Acme builds bridges.",
        audience: "Cities",
        offerings: ["Bridges"],
        signals: [
          { kind: "hiring", detail: "Hiring project managers", quote: "We are hiring three project managers" },
          { kind: "growth", detail: "Invented", quote: "We doubled revenue last year" },
        ],
        painPoints: [{ point: "Coordination", quote: "coordinate our growing teams" }, { point: "Invented", quote: "our spreadsheets are a mess" }],
        fit: "Taskly keeps teams in sync.",
        angle: "Coordination as they grow",
        nextStep: "A 15-minute call",
      },
      pages,
    );
    expect(brief.signals).toEqual([{ kind: "hiring", detail: "Hiring project managers", quote: "We are hiring three project managers", url: "https://acme.example/careers" }]);
    expect(brief.painPoints.map((p) => p.point)).toEqual(["Coordination"]);
    expect(brief.pages).toEqual(["https://acme.example/careers"]);
  });

  it("researches again after 30 days, or after 7 when nothing was found", () => {
    const now = new Date("2027-02-24T00:00:00Z");
    const ago = (d: number) => new Date(now.getTime() - d * 86_400_000);
    const brief = verifyBrief({ summary: "s", audience: "", offerings: [], signals: [], painPoints: [], fit: "f", angle: "a", nextStep: "n" }, []);
    expect(brief.method).toBe(RESEARCH_METHOD);
    expect(needsResearch({ brief: null, briefedAt: null }, now)).toBe(true);
    expect(needsResearch({ brief, briefedAt: ago(10) }, now)).toBe(false);
    expect(needsResearch({ brief, briefedAt: ago(31) }, now)).toBe(true);
    expect(needsResearch({ brief: null, briefedAt: ago(3) }, now)).toBe(false);
    expect(needsResearch({ brief: null, briefedAt: ago(8) }, now)).toBe(true);
  });

  it("reads the site, stores a verified brief and drafts a proposal from it", async () => {
    const { org, product } = await setup({ level: 2 });
    const b = await makeBusiness(org.id, product.id);
    const o = new URL(b.website).origin;
    const site: Record<string, ReturnType<typeof page>> = {
      [o]: page(`${o}/`, "Acme home. We help cities plan projects.", [`${o}/about`, `${o}/contact`, `${o}/services`, `${o}/careers`, `${o}/blog`]),
      [`${o}/about`]: page(`${o}/about`, "About Acme. We struggle to keep track of tasks across teams."),
      [`${o}/contact`]: page(`${o}/contact`, "Write to info@example."),
      [`${o}/services`]: page(`${o}/services`, "Project planning services for city departments."),
      [`${o}/careers`]: page(`${o}/careers`, "We are hiring two project coordinators this spring."),
      [`${o}/blog`]: page(`${o}/blog`, "News", [`${o}/blog/new-office-opening`]),
      [`${o}/blog/new-office-opening`]: page(`${o}/blog/new-office-opening`, "We are opening a second office in Springfield."),
    };
    m.fetchSite.mockImplementation(async (url: string) => site[url.replace(/\/+$/, "")] ?? null);
    const proposalBody =
      "Hello, I am Ada Sender from Taskly. I read on your careers page that you are hiring two project coordinators this spring. " +
      "You also say you struggle to keep track of tasks across teams, which usually gets harder as a team grows. " +
      "Here is what Taskly could do for Acme:\n- give every city project one shared task list\n- show each coordinator what is due this week\n- keep updates in one place instead of email threads\n" +
      "Would a 15-minute call next week be useful? If this is not a priority, just say so and I will not follow up.";
    const calls: { purpose: string; prompt: string; system: string }[] = [];
    m.runAI.mockImplementation(async (_db: unknown, call: { purpose: string; prompt: string; system: string }) => {
      calls.push(call);
      if (call.purpose.startsWith("prospect research")) {
        return aiOk({
          summary: "Acme plans projects for city departments.",
          audience: "City departments",
          offerings: ["Project planning"],
          signals: [
            { kind: "hiring", detail: "Hiring project coordinators", quote: "We are hiring two project coordinators this spring" },
            { kind: "growth", detail: "Invented growth", quote: "Revenue grew 300% this year" },
            { kind: "growth", detail: "Second office", quote: "opening a second office in Springfield" },
          ],
          painPoints: [{ point: "Task tracking across teams", quote: "We struggle to keep track of tasks across teams" }],
          fit: "Taskly gives their growing teams one shared task list.",
          angle: "Coordination while they hire and open an office",
          nextStep: "A 15-minute call",
        });
      }
      return aiOk({ subject: "Shared task lists for Acme's project teams", body: proposalBody });
    });

    const r = await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(r.created).toBe(1);
    expect(r.summary).toContain("1 organisation(s) researched");

    const [stored] = await db.select().from(businesses).where(eq(businesses.id, b.id));
    expect(stored!.briefedAt).toBeTruthy();
    expect(stored!.brief!.pages.length).toBeGreaterThanOrEqual(6); // home, contact, about, services, careers, blog, newest post
    expect(stored!.brief!.pages).toContain(`${o}/blog/new-office-opening`);
    expect(stored!.brief!.signals.map((s) => s.detail)).toEqual(["Hiring project coordinators", "Second office"]); // invented quote dropped
    expect(stored!.brief!.painPoints).toHaveLength(1);

    const proposalCall = calls.find((c) => c.purpose === "business proposal email")!;
    expect(proposalCall.prompt).toContain("prospect research");
    expect(proposalCall.prompt).toContain("We are hiring two project coordinators this spring");
    expect(proposalCall.prompt).not.toContain("Revenue grew 300%");
    expect(proposalCall.system).toContain(`${MAX_PROPOSAL_WORDS}`);

    const [msg] = await db.select().from(outreachMessages).where(eq(outreachMessages.businessId, b.id));
    expect(msg!.step).toBe(1);
    expect(msg!.body).toContain("- give every city project one shared task list");
    expect(msg!.body).toContain("Unsubscribe");

    // A second run neither researches nor drafts again.
    calls.length = 0;
    const again = await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(again.created).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("still proposes from the discovery evidence when the site cannot be read, and records the attempt", async () => {
    const { org, product } = await setup({ level: 2 });
    const b = await makeBusiness(org.id, product.id);
    m.fetchSite.mockResolvedValue(null);
    m.runAI.mockResolvedValue(aiOk({ subject: "Task tracking for your teams", body: "Hello, I read that your team keeps track of tasks across teams. I write from Ada Sender about Taskly. Would a short call help?" }));
    const r = await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(r.created).toBe(1);
    const [stored] = await db.select().from(businesses).where(eq(businesses.id, b.id));
    expect(stored!.brief).toBeNull();
    expect(stored!.briefedAt).toBeTruthy();
    expect(m.runAI).toHaveBeenCalledTimes(1); // no research call without pages
  });

  it(`researches at most ${MAX_RESEARCH_PER_RUN} organisations per run; the rest wait for the next run`, async () => {
    const { org, product } = await setup({ level: 2, settings: { dailyLimit: 20 } });
    for (let i = 0; i < MAX_RESEARCH_PER_RUN + 2; i++) await makeBusiness(org.id, product.id);
    m.fetchSite.mockResolvedValue(null);
    m.runAI.mockResolvedValue(aiOk({ subject: "Task tracking for your teams", body: "Hello, I read that your team keeps track of tasks across teams. I write from Ada Sender about Taskly. Would a short call help?" }));
    const r = await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(r.created).toBe(MAX_RESEARCH_PER_RUN);
    expect(r.summary).toContain("2 waiting for research in the next run");
  });

  const high = (v: number) => ({ value: v, reason: "from the research" });
  const allScores = (v: number) => ({ relevance: high(v), need: high(v), intent: high(v), industry: high(v), value: high(v), conversion: high(v) });

  it("re-scoring cannot lift a business without verified quotes", () => {
    const at = new Date("2026-12-24T00:00:00Z");
    const empty = verifyBrief({ summary: "s", audience: "", offerings: [], signals: [], painPoints: [], fit: "f", angle: "a", nextStep: "n" }, []);
    const r = requalify({ evidence: [], qualification: { compliance: high(90), cost: high(90) }, verification: "verified", status: "new" }, empty, allScores(95), at);
    expect(r.qualification.need!.value).toBe(20);
    expect(r.qualification.intent!.value).toBe(0); // intent never exceeds evidence quality (0 here)
    expect(r.status).toBe("new");
    expect(r.score).toBeLessThan(40);
  });

  /** A small public site whose pages contain the quotes the research cites. */
  function researchSite(o: string) {
    const site: Record<string, ReturnType<typeof page>> = {
      [o]: page(`${o}/`, "Home of a planning firm.", [`${o}/about`, `${o}/careers`, `${o}/services`]),
      [`${o}/about`]: page(`${o}/about`, "Our teams lose hours chasing task updates by email."),
      [`${o}/careers`]: page(`${o}/careers`, "We are hiring four project leads to run more client projects."),
      [`${o}/services`]: page(`${o}/services`, "We are evaluating a shared task tool for all departments this quarter."),
    };
    m.fetchSite.mockImplementation(async (url: string) => site[url.replace(/\/+$/, "")] ?? null);
  }
  const researchAnswer = {
    summary: "A planning firm.",
    audience: "Clients",
    offerings: ["Planning"],
    signals: [
      { kind: "hiring", detail: "Hiring project leads", quote: "We are hiring four project leads" },
      { kind: "technology", detail: "Evaluating a task tool", quote: "evaluating a shared task tool for all departments" },
    ],
    painPoints: [{ point: "Chasing updates by email", quote: "Our teams lose hours chasing task updates by email" }],
    fit: "Taskly replaces email chasing with one task list.",
    angle: "Less chasing while they grow",
    nextStep: "A 15-minute call",
    scores: allScores(85),
  };

  it("research with verified evidence qualifies a business and its proposal is drafted in the same run", async () => {
    const { org, product } = await setup({ level: 2 });
    const b = await makeBusiness(org.id, product.id, { status: "new", score: 45, qualification: { compliance: high(90), cost: high(90), need: high(30) } });
    researchSite(new URL(b.website).origin);
    m.runAI.mockImplementation(async (_db: unknown, call: { purpose: string }) =>
      call.purpose.startsWith("prospect research")
        ? aiOk(researchAnswer)
        : aiOk({ subject: "One task list for your project leads", body: "Hello, I am Ada Sender from Taskly. You mention your teams lose hours chasing task updates by email.\n- one shared task list\n- weekly due items per lead\nWould a 15-minute call help? If not, just say so." }),
    );
    const r = await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(r.summary).toContain("1 newly qualified");
    expect(r.created).toBe(1);
    const [stored] = await db.select().from(businesses).where(eq(businesses.id, b.id));
    expect(stored!.status).toBe("qualified");
    expect(stored!.score).toBeGreaterThanOrEqual(60);
    expect(stored!.evidence).toHaveLength(4); // the discovery quote plus three verified research quotes
    expect(stored!.qualification.compliance!.value).toBe(90); // unchanged by research
  });

  it("researches and re-scores while outreach is off, without drafting", async () => {
    const { org, product } = await setup({ level: 2, settings: { postalAddress: "" } });
    const b = await makeBusiness(org.id, product.id, { status: "new", score: 45, qualification: { compliance: high(90), cost: high(90) } });
    researchSite(new URL(b.website).origin);
    m.runAI.mockImplementation(async (_db: unknown, call: { purpose: string }) => (call.purpose.startsWith("prospect research") ? aiOk(researchAnswer) : aiOff));
    const r = await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(r.created).toBe(0);
    expect(r.summary).toContain("meanwhile 1 organisation(s) researched, 1 newly qualified");
    const [stored] = await db.select().from(businesses).where(eq(businesses.id, b.id));
    expect(stored!.status).toBe("qualified");
    expect(m.runAI).toHaveBeenCalledTimes(1);
  });

  it("does not research businesses below the research score", async () => {
    const { org, product } = await setup({ level: 2 });
    const b = await makeBusiness(org.id, product.id, { status: "new", score: 20 });
    researchSite(new URL(b.website).origin);
    await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(m.runAI).not.toHaveBeenCalled();
    const [stored] = await db.select().from(businesses).where(eq(businesses.id, b.id));
    expect(stored!.briefedAt).toBeNull();
  });

  it("rejects a proposal over the proposal word limit", async () => {
    const { org, product } = await setup({ level: 2 });
    await makeBusiness(org.id, product.id);
    m.fetchSite.mockResolvedValue(null);
    m.runAI.mockResolvedValue(aiOk({ subject: "A proposal for your teams", body: `Hello, ${"word ".repeat(MAX_PROPOSAL_WORDS + 5)}` }));
    const r = await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    expect(r.created).toBe(0);
    expect(r.summary).toContain("body too long");
  });
});

describe("on-topic research", () => {
  const pg = (url: string, text: string, links: { href: string; label?: string }[] = []) => ({
    url,
    text,
    html: `<html><body>${links.map((l) => `<a href="${l.href}">${l.label ?? "x"}</a>`).join("")}<p>${text}</p></body></html>`,
    fetchedAt: new Date("2026-12-20T00:00:00Z"),
  });
  const mailbridge = {
    name: "MailBridge",
    tagline: "Move Outlook mail to Thunderbird, and prove nothing was lost.",
    description: "MailBridge converts Outlook PST, OST and MBOX files into folders Thunderbird can import. Use it online at mailbridge.vicezion.com, or run it on your own Linux server.",
    audience: "IT administrators and universities",
  };
  const quoted = (v: number) => ({ value: v, reason: "from the research" });
  const scores = (v: number) => ({ relevance: quoted(v), need: quoted(v), intent: quoted(v), industry: quoted(v), value: quoted(v), conversion: quoted(v) });

  it("takes the tools, formats and platforms a product names as its topics, not its own name or common words", () => {
    const t = productTerms(mailbridge);
    expect(t).toEqual(expect.arrayContaining(["outlook", "thunderbird", "pst", "ost", "mbox", "linux"]));
    expect(t).not.toContain("mailbridge");
    expect(t).not.toContain("use");
    expect(t.some((x) => x.includes("vicezion"))).toBe(false);
  });

  it("picks the links whose address or text mentions the topics, most on-topic first", () => {
    const o = "https://uni.example";
    const links = [
      { url: `${o}/news`, text: "News" },
      { url: `${o}/it/email/thunderbird-setup`, text: "Set up Thunderbird" },
      { url: `${o}/it/outlook-retirement`, text: "Outlook is being retired" },
      { url: `${o}/files/outlook-guide.pdf`, text: "Outlook guide (PDF)" },
      { url: `${o}/about`, text: "About us" },
    ];
    expect(pickNeedLinks(links, ["outlook", "thunderbird"], [`${o}/about`], 3)).toEqual([`${o}/it/outlook-retirement`, `${o}/it/email/thunderbird-setup`]);
    expect(pickNeedLinks(links, [], [], 3)).toEqual([]);
  });

  it("gives the model the passage that mentions a topic even deep in a long page, word for word", () => {
    const text = `${"Welcome to our campus. ".repeat(300)}From March all staff mailboxes move from Outlook to Thunderbird. ${"Opening hours apply. ".repeat(300)}`;
    const f = focusText(text, ["thunderbird"], 3000);
    expect(f.length).toBeLessThanOrEqual(3000);
    expect(f).toContain("all staff mailboxes move from Outlook to Thunderbird");
    expect(text).toContain(f.split(" … ")[1]!.trim());
    expect(focusText("short page", ["thunderbird"])).toBe("short page");
  });

  it("holds need and intent at 40 unless a verified quote mentions the product's topics", () => {
    const at = new Date("2026-12-30T00:00:00Z");
    const base = { qualification: { compliance: quoted(90), cost: quoted(90) }, verification: "verified" as const, status: "new" as const };
    const offTopic = verifyBrief(
      { summary: "s", audience: "", offerings: [], signals: [{ kind: "growth", detail: "Growing", quote: "We welcomed 2,000 new students this year" }], painPoints: [], fit: "f", angle: "a", nextStep: "n" },
      [pg("https://uni.example/news", "We welcomed 2,000 new students this year.")],
    );
    const a = requalify({ ...base, evidence: [] }, offTopic, scores(85), at, ["outlook", "thunderbird"]);
    expect(a.qualification.need!.value).toBe(40);
    expect(a.qualification.intent!.value).toBeLessThanOrEqual(40);
    expect(a.qualification.need!.reason).toContain("no verified quote mentions");
    const onTopic = verifyBrief(
      { summary: "s", audience: "", offerings: [], signals: [{ kind: "technology", detail: "Moving to Thunderbird", quote: "staff mailboxes move from Outlook to Thunderbird" }], painPoints: [], fit: "f", angle: "a", nextStep: "n" },
      [pg("https://uni.example/it", "From March all staff mailboxes move from Outlook to Thunderbird.")],
    );
    const b = requalify({ ...base, evidence: [] }, onTopic, scores(85), at, ["outlook", "thunderbird"]);
    expect(b.qualification.need!.value).toBe(85);
    expect(b.score).toBeGreaterThan(a.score);
    // Without topics (older callers) nothing changes.
    expect(requalify({ ...base, evidence: [] }, offTopic, scores(85), at).qualification.need!.value).toBe(85);
  });

  it("reads on-topic pages first, from the links it sees and else from the sitemap", async () => {
    const o = "https://uni.example";
    const site: Record<string, ReturnType<typeof pg>> = {
      [`${o}/it/mail-migration`]: pg(`${o}/it/mail-migration`, "Mail migration: Outlook archives (PST) will be moved."),
      [`${o}/careers/linux-admin`]: pg(`${o}/careers/linux-admin`, "We are hiring a Linux administrator."),
      [`${o}/services`]: pg(`${o}/services`, "Teaching and research."),
    };
    m.fetchSite.mockImplementation(async (url: string) => site[url.replace(/\/+$/, "")] ?? null);
    m.sitemap.mockResolvedValueOnce([`${o}/careers/linux-admin`, `${o}/campus-map`]);
    const home = pg(`${o}/`, "University home.", [{ href: `${o}/services`, label: "Services" }, { href: `${o}/it/mail-migration`, label: "Moving away from Outlook" }]);
    const pages = await readSite([home], undefined, ["outlook", "pst", "linux"]);
    expect(pages.map((p) => p.url)).toEqual([`${o}/`, `${o}/it/mail-migration`, `${o}/careers/linux-admin`, `${o}/services`]);
  });

  it("redoes research made with the older method, but not a current one", () => {
    const now = new Date("2027-01-10T00:00:00Z");
    const recent = new Date("2027-01-05T00:00:00Z");
    const current = verifyBrief({ summary: "s", audience: "", offerings: [], signals: [], painPoints: [], fit: "f", angle: "a", nextStep: "n" }, []);
    const older = { ...current, method: undefined };
    expect(needsResearch({ brief: older, briefedAt: recent }, now)).toBe(true);
    expect(needsResearch({ brief: current, briefedAt: recent }, now)).toBe(false);
  });

  it("tells the research which topics show a need, from the product and the model's suggestions", async () => {
    const { org, product } = await setup({ level: 2, settings: { postalAddress: "" } });
    const b = await makeBusiness(org.id, product.id, { status: "new", score: 45 });
    const o = new URL(b.website).origin;
    m.fetchSite.mockImplementation(async (url: string) => (url.replace(/\/+$/, "") === o ? pg(`${o}/`, "We plan an email migration for all staff this spring.") : null));
    m.topics.mockResolvedValueOnce(aiOk({ terms: ["email migration", "software"] }));
    m.runAI.mockResolvedValue(aiOff);
    await runOutreachPlanner(db, { organizationId: org.id, productId: product.id });
    const call = m.runAI.mock.calls.find((c) => String((c[1] as { purpose: string }).purpose).startsWith("prospect research"))!;
    const prompt = (call[1] as { prompt: string }).prompt;
    expect(prompt).toContain("Topics that would show");
    expect(prompt).toContain("email migration");
    expect(prompt).not.toMatch(/Topics[^\n]*\bsoftware\b/); // generic words are dropped
  });
});
