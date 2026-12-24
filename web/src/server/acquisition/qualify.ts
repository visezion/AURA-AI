import { z } from "zod";
import type { Business } from "@/db/schema";
import { boundedText } from "../agents/util";

export const CRITERIA = [
  "relevance",
  "need",
  "intent",
  "evidence",
  "industry",
  "value",
  "cost",
  "compliance",
  "conversion",
] as const;
export type Criterion = (typeof CRITERIA)[number];

export const CRITERION_LABELS: Record<Criterion, string> = {
  relevance: "Product relevance",
  need: "Customer need",
  intent: "Buying intent",
  evidence: "Evidence quality",
  industry: "Industry relevance",
  value: "Potential value",
  cost: "Acquisition cost",
  compliance: "Compliance",
  conversion: "Conversion potential",
};

export const WEIGHTS: Record<Criterion, number> = {
  relevance: 0.15,
  need: 0.15,
  intent: 0.1,
  evidence: 0.15,
  industry: 0.1,
  value: 0.1,
  cost: 0.05,
  compliance: 0.1,
  conversion: 0.1,
};

export const QUALIFY_AT = 60;
export const AI_CRITERIA = ["relevance", "need", "intent", "industry", "value", "conversion"] as const;

const Scored = z.object({ value: z.number().int().min(0).max(100), reason: boundedText(240) });
export const QualifySchema = z.object({
  relevance: Scored,
  need: Scored,
  intent: Scored,
  industry: Scored,
  value: Scored,
  conversion: Scored,
  approach: boundedText(400).optional(),
});
export type QualifyAnswer = z.infer<typeof QualifySchema>;

type Evidence = Business["evidence"];
type Score = { value: number; reason: string };
const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

/** Count, verbatim quotes from the organisation's own site, and recency. Quotes are verbatim by construction (verified before storing). */
export function evidenceQuality(evidence: Evidence, now = new Date()): Score {
  const withQuote = evidence.filter((e) => e.quote.trim().length >= 12);
  const own = withQuote.filter((e) => e.source === "website");
  const count = Math.min(40, withQuote.length * 15);
  const ownPts = own.length > 0 ? 30 : 0;
  const dated = withQuote.filter((e) => e.date && !Number.isNaN(Date.parse(e.date)));
  const recent = dated.filter((e) => now.getTime() - Date.parse(e.date!) < 365 * 86_400_000).length;
  const recencyPts = withQuote.length === 0 ? 0 : recent > 0 ? 30 : dated.length === 0 ? 10 : 0;
  return {
    value: clamp(count + ownPts + recencyPts),
    reason: `${withQuote.length} verbatim quote(s), ${own.length} from the organisation's own site, ${recent} from the last year.`,
  };
}

export function complianceScore(contactType: Business["contactType"], country: string, blocked: string[]): Score {
  if (contactType === "none") return { value: 0, reason: "No public business contact channel was found." };
  const base = contactType === "partner_program" ? 80 : 90;
  if (!country) return { value: Math.min(base, 50), reason: "Country unknown: legal rules cannot be checked yet." };
  if (contactType === "role_email" && blocked.includes(country.toUpperCase())) return { value: 15, reason: `Email outreach to ${country.toUpperCase()} is blocked by default (consent rules).` };
  return { value: base, reason: contactType === "role_email" ? "Role address published on the organisation's own site." : contactType === "contact_form" ? "Public contact form." : "Public partner-program page." };
}

export function costScore(contactType: Business["contactType"]): Score {
  if (contactType === "none") return { value: 0, reason: "No channel." };
  return { value: contactType === "partner_program" ? 70 : 90, reason: "A free channel (own email or the organisation's public form)." };
}

/** Never lets the model claim more than the evidence supports: no evidence caps AI criteria low, intent cannot exceed evidence quality. */
export function capAiScores(ai: Record<(typeof AI_CRITERIA)[number], Score>, evidenceValue: number, quoteCount: number): Record<(typeof AI_CRITERIA)[number], Score> {
  const cap = quoteCount === 0 ? 20 : 100;
  const out = {} as Record<(typeof AI_CRITERIA)[number], Score>;
  for (const k of AI_CRITERIA) {
    const limit = k === "intent" ? Math.min(cap, evidenceValue) : cap;
    out[k] = { value: Math.min(ai[k].value, limit), reason: ai[k].reason };
  }
  return out;
}

export function weightedScore(q: Record<string, Score>): number {
  let total = 0;
  for (const c of CRITERIA) total += (q[c]?.value ?? 0) * WEIGHTS[c];
  return clamp(total);
}

/** "qualified" needs score >= 60 and verification; otherwise it stays as it was (new). */
export function statusFor(score: number, verification: Business["verification"], current: Business["status"]): Business["status"] {
  if (current !== "new" && current !== "qualified") return current;
  if (verification === "rejected") return "dismissed";
  return score >= QUALIFY_AT && verification === "verified" ? "qualified" : "new";
}
