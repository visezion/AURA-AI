import { OPPORTUNITY_CRITERIA, type ClaimType, type OpportunityCriterion } from "@/db/schema";

/** For cost and risk, a higher score means cheaper / safer. */
export const DEFAULT_WEIGHTS: Record<OpportunityCriterion, number> = {
  demand: 8,
  relevance: 8,
  pain: 7,
  advantage: 6,
  revenue: 6,
  ease: 6,
  cost: 7,
  evidence: 7,
  confidence: 5,
  alignment: 5,
  risk: 6,
};

export const CRITERION_LABELS: Record<OpportunityCriterion, string> = {
  demand: "Demand",
  relevance: "Relevance",
  pain: "Pain",
  advantage: "Advantage",
  revenue: "Revenue potential",
  ease: "Ease",
  cost: "Low cost",
  evidence: "Evidence",
  confidence: "Confidence",
  alignment: "Alignment",
  risk: "Low risk",
};

const clampWeight = (n: number) => Math.max(0, Math.min(10, n));

/** Default weights overridden by the organization's own (unknown keys and non-numbers ignored; clamped 0–10). */
export function effectiveWeights(org: { scoringWeights?: Record<string, number> | null }): Record<OpportunityCriterion, number> {
  const out = { ...DEFAULT_WEIGHTS };
  const custom = org.scoringWeights ?? {};
  for (const key of OPPORTUNITY_CRITERIA) {
    const v = custom[key];
    if (typeof v === "number" && Number.isFinite(v)) out[key] = clampWeight(v);
  }
  return out;
}

/** Weighted mean of the criteria present (0–100 integer). Missing criteria are ignored and weights renormalised. */
export function weightedScore(
  scores: Partial<Record<OpportunityCriterion, { value: number } | number>>,
  weights: Record<OpportunityCriterion, number> = DEFAULT_WEIGHTS,
): number {
  let sum = 0;
  let total = 0;
  for (const key of OPPORTUNITY_CRITERIA) {
    const s = scores[key];
    const raw = typeof s === "number" ? s : s?.value;
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
    const w = weights[key] ?? 0;
    if (w <= 0) continue;
    sum += Math.max(0, Math.min(100, raw)) * w;
    total += w;
  }
  return total === 0 ? 0 : Math.round(sum / total);
}

export type ScoringFinding = { claimType: ClaimType; confidence: number; freshUntil: Date | null; sourceUrl?: string };

const CLAIM_WEIGHT: Record<ClaimType, number> = { fact: 1, inference: 0.6, hypothesis: 0.25 };

/** Freshness 0–1: no expiry date = 0.7; expired = 0.2; otherwise rises with the time left (30+ days = 1). */
function freshness(f: ScoringFinding, now: Date): number {
  if (!f.freshUntil) return 0.7;
  const days = (f.freshUntil.getTime() - now.getTime()) / 86_400_000;
  if (days <= 0) return 0.2;
  return Math.min(1, 0.4 + (days / 30) * 0.6);
}

/**
 * How strong the supporting evidence is, from findings alone (never from the model):
 * more findings help with diminishing returns (saturating at ~6), weighted by claim type and freshness.
 */
export function evidenceScore(findings: ScoringFinding[], now = new Date()): number {
  if (findings.length === 0) return 0;
  const strength = findings.reduce((a, f) => a + CLAIM_WEIGHT[f.claimType] * freshness(f, now), 0);
  return Math.round(Math.min(100, (1 - Math.exp(-strength / 2.5)) * 100));
}

/** How much to trust the evidence: the claim-type- and freshness-weighted mean of the findings' own confidence. */
export function confidenceScore(findings: ScoringFinding[], now = new Date()): number {
  if (findings.length === 0) return 0;
  let sum = 0;
  let total = 0;
  for (const f of findings) {
    const w = CLAIM_WEIGHT[f.claimType] * freshness(f, now);
    sum += Math.max(0, Math.min(100, f.confidence)) * w;
    total += w;
  }
  return total === 0 ? 0 : Math.round(sum / total);
}
