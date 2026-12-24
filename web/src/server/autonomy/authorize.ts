import { and, eq, gte, like, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { decisions, orgPolicies, type Organization, type PolicyCategory } from "@/db/schema";
import { autonomyOf } from "../policy";

export type PolicyDecision = "allow" | "approval" | "deny";
export type Authorization = {
  decision: PolicyDecision;
  reasons: string[];
  limits: Record<string, number | string | boolean>;
  /** One readable sentence: the decision and why. */
  explanation: string;
};
type OrgFacts = Pick<Organization, "id" | "autonomyLevel" | "zeroBudget" | "paused" | "emergencyStop" | "mode">;

/**
 * Default policy per autonomy level (index 0 = level 1). An organisation's own rows in org_policies
 * override these, except that they can never loosen the hard rules applied in `authorize`.
 */
export const DEFAULT_POLICY: Record<PolicyCategory, ("allow" | "approval" | "deny")[]> = {
  research: ["allow", "allow", "allow", "allow", "allow"],
  strategy_activation: ["deny", "approval", "approval", "approval", "allow"],
  campaign_creation: ["deny", "approval", "approval", "approval", "allow"],
  experiment_start: ["deny", "deny", "deny", "approval", "allow"],
  asset_generation: ["deny", "allow", "allow", "allow", "allow"],
  social_publishing: ["deny", "approval", "allow", "allow", "allow"],
  website_publishing: ["deny", "approval", "approval", "allow", "allow"],
  outreach_email: ["deny", "approval", "approval", "approval", "approval"],
  competitor_confirmation: ["deny", "approval", "approval", "approval", "allow"],
  campaign_pause: ["approval", "approval", "allow", "allow", "allow"],
  new_external_permission: ["deny", "approval", "approval", "approval", "approval"],
  spending: ["deny", "approval", "approval", "approval", "approval"],
};

const RANK = { allow: 0, approval: 1, deny: 2 } as const;
export const stricter = (a: PolicyDecision, b: PolicyDecision): PolicyDecision => (RANK[a] >= RANK[b] ? a : b);

/** Categories whose policy can carry a per-day limit (each "done" decision counts one). */
export const LIMITED_CATEGORIES: readonly PolicyCategory[] = [
  "campaign_creation",
  "experiment_start",
  "asset_generation",
  "social_publishing",
  "website_publishing",
  "outreach_email",
  "competitor_confirmation",
  "campaign_pause",
];

/**
 * Hard rules a person cannot loosen: the least strict decision a category may have. Returns null when the
 * category has no hard floor. Used by `authorize` and by the policies page to show locked cells.
 */
export function hardFloor(org: Pick<Organization, "zeroBudget" | "autonomyLevel" | "mode" | "paused" | "emergencyStop">, category: PolicyCategory): { floor: PolicyDecision; reason: string } | null {
  if (category === "spending" && org.zeroBudget) return { floor: "deny", reason: "Zero-budget mode is on, so spending is always denied." };
  if (category === "spending") return { floor: "approval", reason: "Spending always needs a person." };
  if (category === "new_external_permission") return { floor: "approval", reason: "New external permissions always need a person." };
  if (category === "outreach_email" && autonomyOf(org) < 5) {
    return { floor: "approval", reason: "Outreach below autonomy level 5 always needs a person." };
  }
  return null;
}

const startOfUtcDay = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/** How many decisions with outcome "done" were recorded today (UTC) for the category. */
export async function doneToday(db: Db, organizationId: number, category: string, now = new Date()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(decisions)
    .where(and(eq(decisions.organizationId, organizationId), eq(decisions.category, category), like(decisions.outcome, "done%"), gte(decisions.createdAt, startOfUtcDay(now))));
  return row?.n ?? 0;
}

/** Per-day limit check: ok is false once today's "done" decisions in this category reach limits.perDay. No perDay means no limit. */
export async function withinLimit(
  db: Db,
  org: { id: number },
  category: PolicyCategory,
  limits: Authorization["limits"],
  now = new Date(),
): Promise<{ ok: boolean; used: number; limit: number | null }> {
  const raw = limits.perDay;
  const limit = typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
  if (limit === null) return { ok: true, used: 0, limit: null };
  const used = await doneToday(db, org.id, category, now);
  return { ok: used < limit, used, limit };
}

function explain(category: PolicyCategory, decision: PolicyDecision, reasons: string[]): string {
  const verb = decision === "allow" ? "allowed automatically" : decision === "approval" ? "needs a person's approval" : "denied";
  return `${category.replace(/_/g, " ")} is ${verb}. ${reasons.join(" ")}`.trim();
}

/**
 * Policy-based authorization for autonomous actions. Order: emergency stop and pause deny everything
 * except research; then the organisation's policy row (or the level default); then the hard rules
 * (zero-budget spending, new external permissions, outreach below level 5) which no row can loosen;
 * then the per-day limit. AURA never edits policies itself; only a person does (see /settings/policies).
 */
export async function authorize(
  db: Db,
  org: OrgFacts,
  category: PolicyCategory,
  ctx: { costMicros?: number; now?: Date } = {},
): Promise<Authorization> {
  const done = (decision: PolicyDecision, reasons: string[], limits: Authorization["limits"] = {}): Authorization => ({
    decision,
    reasons,
    limits,
    explanation: explain(category, decision, reasons),
  });
  if (org.emergencyStop) return done("deny", ["Emergency stop is on."]);
  if (org.paused && category !== "research") return done("deny", ["The organization is paused."]);
  const level = autonomyOf({ mode: org.mode, paused: org.paused, emergencyStop: org.emergencyStop, autonomyLevel: org.autonomyLevel, zeroBudget: org.zeroBudget });
  const reasons: string[] = [];
  let decision = DEFAULT_POLICY[category][level - 1]!;
  let limits: Authorization["limits"] = {};
  const [row] = await db
    .select()
    .from(orgPolicies)
    .where(and(eq(orgPolicies.organizationId, org.id), eq(orgPolicies.category, category)));
  if (row) {
    decision = row.decision;
    limits = row.limits;
    reasons.push(`Organization policy: ${row.decision}.`);
  } else {
    reasons.push(`Default for autonomy level ${level}: ${decision}.`);
  }
  const floor = hardFloor(org, category);
  if (floor && stricter(decision, floor.floor) !== decision) {
    decision = floor.floor;
    reasons.push(floor.reason);
  }
  if ((ctx.costMicros ?? 0) > 0 && org.zeroBudget && category !== "spending") {
    decision = "deny";
    reasons.push("Zero-budget mode is on and this would cost money.");
  }
  if (decision === "allow") {
    const lim = await withinLimit(db, org, category, limits, ctx.now);
    if (!lim.ok) {
      decision = "deny";
      reasons.push(`Daily limit reached (${lim.used} of ${lim.limit} today).`);
    }
  }
  return done(decision, reasons, limits);
}
