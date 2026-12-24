import { z } from "zod";
import type { Db } from "@/db";
import type { Business } from "@/db/schema";
import { normalizeForQuote } from "../intel/findings";
import { enqueue } from "../jobs/queue";
import { robotsAllows } from "../research/robots";
import { htmlToText, safeFetch } from "../safe-fetch";
import { classifyBusinessEmail, hostOf, normalizeCountry } from "./contacts";
import type { Candidate } from "./discover";

/**
 * Importing organisations found by outside research (a person, or a research agent) into the Acquisition
 * Center. Nothing in the file is trusted: every quote is re-checked against its source page, contacts are
 * only kept when they are role addresses published on the organisation's own site, and each candidate
 * still goes through the normal discovery pipeline (site inspection, AI qualification, scoring,
 * suppression and the outreach readiness gate).
 */

export const MAX_IMPORT = 100;
export const IMPORT_BATCH = 12;

const str = (max: number) => z.string().trim().max(max).catch("");

export const ImportRecord = z.object({
  name: z.string().trim().min(1).max(200),
  website: z.string().trim().url().max(500),
  industry: str(120),
  country: str(60),
  kind: z.enum(["customer", "partner", "reseller", "integrator"]).catch("customer"),
  evidence: z
    .array(z.object({ url: z.string().trim().url().max(1000), quote: z.string().trim().min(1).max(600), source: str(200), date: str(40) }).passthrough())
    .max(6)
    .catch([]),
  contactChannel: str(500),
  contactType: z.enum(["role_email", "contact_form", "partner_program", "none"]).catch("none"),
  contactSourceUrl: str(1000),
}).passthrough();
export type ImportRecord = z.infer<typeof ImportRecord>;

/** What the discovery run receives per imported organisation: a candidate plus an unverified contact hint. */
export type ImportedCandidate = Candidate & { contactHint?: { channel: string; type: Business["contactType"]; sourceUrl: string } };

export const ImportedCandidateSchema = z.object({
  name: z.string(),
  website: z.string(),
  industry: z.string(),
  country: z.string(),
  discoveredBy: z.string(),
  kind: z.enum(["customer", "partner", "reseller", "integrator"]),
  evidence: z.array(z.object({ url: z.string(), quote: z.string(), source: z.string(), date: z.string().optional() })),
  contactHint: z.object({ channel: z.string(), type: z.enum(["role_email", "contact_form", "partner_program", "none"]), sourceUrl: z.string() }).optional(),
});

/** Parses pasted JSON (an array, or an object with an array under any key). Invalid rows are reported, not fatal. */
export function parseImport(text: string): { records: ImportRecord[]; skipped: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("That is not valid JSON. Paste an array of organisations.");
  }
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw).find(Array.isArray) : null;
  if (!Array.isArray(list)) throw new Error("Paste a JSON array of organisations.");
  const records: ImportRecord[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const [i, row] of list.entries()) {
    const r = ImportRecord.safeParse(row);
    if (!r.success) {
      skipped.push(`row ${i + 1}: ${r.error.issues[0]?.path.join(".") || "invalid"} ${r.error.issues[0]?.message ?? ""}`.trim());
      continue;
    }
    const host = hostOf(r.data.website);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    records.push(r.data);
    if (records.length >= MAX_IMPORT) break;
  }
  return { records, skipped };
}

export function toCandidate(r: ImportRecord): ImportedCandidate {
  return {
    name: r.name,
    website: r.website,
    industry: r.industry,
    country: normalizeCountry(r.country, hostOf(r.website)),
    discoveredBy: "research import",
    kind: r.kind,
    evidence: r.evidence.map((e) => ({ url: e.url, quote: e.quote, source: e.source || "research", ...(e.date ? { date: e.date } : {}) })),
    contactHint: r.contactType !== "none" && r.contactChannel ? { channel: r.contactChannel, type: r.contactType, sourceUrl: r.contactSourceUrl } : undefined,
  };
}

/** Queues the import as discovery jobs of IMPORT_BATCH organisations each. Returns the number of jobs queued. */
export async function queueResearchImport(db: Db, organizationId: number, productId: number, records: ImportRecord[]): Promise<number> {
  const stamp = Date.now().toString(36);
  let queued = 0;
  for (let i = 0; i < records.length; i += IMPORT_BATCH) {
    const candidates = records.slice(i, i + IMPORT_BATCH).map(toCandidate);
    const id = await enqueue(
      db,
      "acquisition.import",
      { organizationId, productId, candidates },
      { organizationId, idempotencyKey: `acquisition.import:${productId}:${stamp}:${i}`, timeoutSeconds: 900, maxAttempts: 2 },
    );
    if (id) queued++;
  }
  return queued;
}

/* ------------------------- verification during the run ------------------------- */

async function pageText(url: string, signal?: AbortSignal): Promise<{ url: string; html: string; text: string } | null> {
  try {
    if (!(await robotsAllows(url, signal))) return null;
    const res = await safeFetch(url, { signal });
    if (res.status >= 400 || res.contentType !== "text/html") return null;
    return { url: res.url, html: res.text, text: htmlToText(res.text, 80000) };
  } catch {
    return null;
  }
}

/** Keeps only the quotes that really appear on their cited page (verbatim after normalisation). */
export async function verifyImportedEvidence(evidence: Business["evidence"], signal?: AbortSignal): Promise<{ kept: Business["evidence"]; dropped: number }> {
  const kept: Business["evidence"] = [];
  const cache = new Map<string, string | null>();
  for (const e of evidence) {
    const q = normalizeForQuote(e.quote);
    if (q.length < 12) continue;
    if (!cache.has(e.url)) cache.set(e.url, (await pageText(e.url, signal))?.text ?? null);
    const text = cache.get(e.url);
    if (text && normalizeForQuote(text).includes(q)) kept.push({ ...e, quote: e.quote.slice(0, 300), date: e.date || new Date().toISOString() });
  }
  return { kept, dropped: evidence.length - kept.length };
}

/**
 * The research's contact, accepted only when the site inspection found nothing better and the contact is
 * on the organisation's own site: a role address must appear on its cited page; a form or partner page must
 * load on the same host.
 */
export async function acceptContactHint(
  hint: ImportedCandidate["contactHint"],
  host: string,
  signal?: AbortSignal,
): Promise<{ contactChannel: string; contactType: Business["contactType"] } | null> {
  if (!hint) return null;
  const sameHost = (u: string) => {
    const h = hostOf(u);
    return !!h && (h === host || h.endsWith(`.${host}`) || host.endsWith(`.${h}`));
  };
  if (hint.type === "role_email") {
    const email = hint.channel.replace(/^mailto:/i, "").trim().toLowerCase();
    if (!classifyBusinessEmail(email, host).ok || !hint.sourceUrl || !sameHost(hint.sourceUrl)) return null;
    const page = await pageText(hint.sourceUrl, signal);
    return page && page.html.toLowerCase().includes(email) ? { contactChannel: email, contactType: "role_email" } : null;
  }
  if (hint.type === "contact_form" || hint.type === "partner_program") {
    if (!sameHost(hint.channel)) return null;
    const page = await pageText(hint.channel, signal);
    return page ? { contactChannel: page.url, contactType: hint.type } : null;
  }
  return null;
}
