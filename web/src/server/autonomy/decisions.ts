import { and, eq, gte, isNull } from "drizzle-orm";
import type { Db } from "@/db";
import { decisions } from "@/db/schema";

export type DecisionInput = {
  organizationId: number;
  productId?: number | null;
  /** Who decided: "autopilot", an agent kind, "policy", "system" or "user:<id>". */
  actor: string;
  /** A POLICY_CATEGORIES value or another short category (e.g. "experiment_review"). */
  category: string;
  /** What was done, e.g. "strategy.activate", "page.publish", "outreach.send", "campaign.pause". */
  action: string;
  subjectType?: string;
  subjectId?: number | null;
  /** Plain-language reason a person can read later. */
  rationale: string;
  /** The facts the decision was based on (ids, scores, counts) — never secrets or personal data. */
  inputs?: Record<string, unknown>;
  /** allow | approval | deny | n/a */
  policyDecision?: string;
  /** What happened: "done", "queued", "blocked: <why>", "failed: <why>". */
  outcome: string;
};

/** Records one autonomous decision for the Decision Timeline. Never throws (decision history must not break the action). */
export async function recordDecision(db: Db, d: DecisionInput): Promise<void> {
  await insertDecision(db, d);
}

/** Outcome text for decisions that wait for a person. */
export const NEEDS_APPROVAL = "needs approval";

async function insertDecision(db: Db, d: DecisionInput): Promise<void> {
  try {
    await db.insert(decisions).values({
      organizationId: d.organizationId,
      productId: d.productId ?? null,
      actor: d.actor.slice(0, 100),
      category: d.category.slice(0, 60),
      action: d.action.slice(0, 100),
      subjectType: (d.subjectType ?? "").slice(0, 60),
      subjectId: d.subjectId ?? null,
      rationale: d.rationale.slice(0, 2000),
      inputs: d.inputs ?? {},
      policyDecision: (d.policyDecision ?? "n/a").slice(0, 20),
      outcome: d.outcome.slice(0, 500),
    });
  } catch {
    // Swallow: the audit log still records the action itself.
  }
}

/**
 * Like recordDecision, but skips the row when an identical one (same category, action, subject and outcome)
 * already exists: forever while it is "needs approval" (until a person resolves it), otherwise within
 * `windowMs` (default 24 h). Keeps hourly autopilot passes from flooding the timeline. Returns true when written.
 */
export async function recordDecisionOnce(db: Db, d: DecisionInput, windowMs = 86_400_000): Promise<boolean> {
  try {
    const since = d.outcome === NEEDS_APPROVAL ? new Date(0) : new Date(Date.now() - windowMs);
    const subject = d.subjectId == null ? isNull(decisions.subjectId) : eq(decisions.subjectId, d.subjectId);
    const dup = await db
      .select({ id: decisions.id })
      .from(decisions)
      .where(
        and(
          eq(decisions.organizationId, d.organizationId),
          eq(decisions.category, d.category.slice(0, 60)),
          eq(decisions.action, d.action.slice(0, 100)),
          eq(decisions.subjectType, (d.subjectType ?? "").slice(0, 60)),
          subject,
          eq(decisions.outcome, d.outcome.slice(0, 500)),
          gte(decisions.createdAt, since),
        ),
      )
      .limit(1);
    if (dup.length) return false;
  } catch {
    // fall through and try to record
  }
  await insertDecision(db, d);
  return true;
}

/** Marks a waiting decision as handled by a person (approved/rejected). Returns false when it was not waiting. */
export async function resolveDecision(db: Db, organizationId: number, decisionId: number, outcome: string): Promise<boolean> {
  const rows = await db
    .update(decisions)
    .set({ outcome: outcome.slice(0, 500) })
    .where(and(eq(decisions.id, decisionId), eq(decisions.organizationId, organizationId), eq(decisions.outcome, NEEDS_APPROVAL)))
    .returning({ id: decisions.id });
  return rows.length > 0;
}
