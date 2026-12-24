import { and, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { campaigns, conversions, organizations, posts, trackedLinks, type Post } from "@/db/schema";
import type { IntelInput, IntelResult } from "../intel/tasks";
import { authorize } from "./authorize";
import { NEEDS_APPROVAL, recordDecisionOnce } from "./decisions";

const DAY = 86_400_000;
export const REVIEW_MIN_AGE_DAYS = 14;
export const REVIEW_MIN_POSTS = 6;
export const REVIEW_MIN_MEASURED_POSTS = 4;
export const REVIEW_BASELINE_DAYS = 60;
export const REVIEW_BASELINE_MIN_POSTS = 5;
export const REVIEW_THRESHOLD = 0.25;

type Metric = "engagement" | "clicks" | "conversions";
type PostStats = { id: number; engagement: number | null; clicks: number | null; conversions: number | null };

const sumMetrics = (m: Post["metrics"]): number | null => {
  if (!m) return null;
  const vals = Object.values(m).filter((v) => typeof v === "number" && Number.isFinite(v));
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
};
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Collected values per post: engagement only when the platform reported metrics, clicks only for posts with a tracked link. Conversions only when the product has any conversion data. */
async function statsFor(db: Db, organizationId: number, rows: Pick<Post, "id" | "metrics">[], conversionsTracked: boolean): Promise<PostStats[]> {
  const ids = rows.map((r) => r.id);
  const links = ids.length
    ? await db
        .select({ postId: trackedLinks.postId, clicks: sql<number>`sum(${trackedLinks.clicks})::int` })
        .from(trackedLinks)
        .where(and(eq(trackedLinks.organizationId, organizationId), inArray(trackedLinks.postId, ids)))
        .groupBy(trackedLinks.postId)
    : [];
  const convs = ids.length
    ? await db
        .select({ postId: conversions.postId, n: sql<number>`count(*)::int` })
        .from(conversions)
        .where(and(eq(conversions.organizationId, organizationId), inArray(conversions.postId, ids)))
        .groupBy(conversions.postId)
    : [];
  const clickBy = new Map(links.map((l) => [l.postId, l.clicks]));
  const convBy = new Map(convs.map((c) => [c.postId, c.n]));
  return rows.map((r) => ({
    id: r.id,
    engagement: sumMetrics(r.metrics),
    clicks: clickBy.has(r.id) ? (clickBy.get(r.id) ?? 0) : null,
    conversions: conversionsTracked ? (convBy.get(r.id) ?? 0) : null,
  }));
}

export type CampaignVerdict =
  | { kind: "insufficient"; reason: string }
  | { kind: "fine"; detail: Record<string, unknown> }
  | { kind: "weak"; detail: Record<string, unknown> };

/**
 * Pure comparison. A metric counts only when the campaign has at least one collected value for it and the
 * product baseline has enough collected posts and a median above zero. Weak = every counted metric is below
 * 25% of the baseline median, and at least 4 campaign posts have any collected metric.
 */
export function judgeCampaign(campaignPosts: PostStats[], baselinePosts: PostStats[]): CampaignVerdict {
  const measured = campaignPosts.filter((p) => p.engagement !== null || p.clicks !== null || p.conversions !== null);
  if (measured.length < REVIEW_MIN_MEASURED_POSTS) {
    return { kind: "insufficient", reason: `Only ${measured.length} of ${campaignPosts.length} posts have collected results (need ${REVIEW_MIN_MEASURED_POSTS}).` };
  }
  const metrics: Metric[] = ["engagement", "clicks", "conversions"];
  const compared: Record<string, { campaignAvg: number; baselineMedian: number; ratio: number }> = {};
  for (const m of metrics) {
    const mine = campaignPosts.map((p) => p[m]).filter((v): v is number => v !== null);
    const base = baselinePosts.map((p) => p[m]).filter((v): v is number => v !== null);
    if (mine.length === 0 || base.length < REVIEW_BASELINE_MIN_POSTS) continue;
    const med = median(base);
    if (med <= 0) continue;
    const avg = mean(mine);
    compared[m] = { campaignAvg: Math.round(avg * 100) / 100, baselineMedian: med, ratio: Math.round((avg / med) * 100) / 100 };
  }
  const entries = Object.entries(compared);
  if (entries.length === 0) return { kind: "insufficient", reason: "The product has no comparable baseline from the previous 60 days." };
  const detail = { measuredPosts: measured.length, posts: campaignPosts.length, compared };
  return entries.every(([, v]) => v.ratio < REVIEW_THRESHOLD) ? { kind: "weak", detail } : { kind: "fine", detail };
}

/**
 * Daily "campaign_review" (agent: orchestrator). Looks at active campaigns older than 14 days with at least 6
 * published posts and pauses one only when real results are below 25% of the product's median on every
 * collected metric. Missing data never causes a pause. Goes through authorize("campaign_pause").
 */
export async function runCampaignReview(db: Db, input: IntelInput, now = new Date()): Promise<IntelResult> {
  const [org] = await db.select().from(organizations).where(eq(organizations.id, input.organizationId));
  if (!org) return { summary: "Organization not found.", created: 0, usedAi: false, costMicros: 0, blocked: "Organization not found." };
  const active = await db
    .select()
    .from(campaigns)
    .where(and(eq(campaigns.organizationId, org.id), eq(campaigns.productId, input.productId), eq(campaigns.status, "active")));
  const cutoff = new Date(now.getTime() - REVIEW_MIN_AGE_DAYS * DAY);
  const baselineFrom = new Date(now.getTime() - REVIEW_BASELINE_DAYS * DAY);
  const notes: string[] = [];
  let paused = 0;

  const [anyConv] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(conversions)
    .where(and(eq(conversions.organizationId, org.id), eq(conversions.productId, input.productId), gte(conversions.occurredAt, baselineFrom)));
  const conversionsTracked = (anyConv?.n ?? 0) > 0;

  for (const c of active) {
    const started = c.startDate ? new Date(`${c.startDate}T00:00:00Z`) : c.createdAt;
    if (started > cutoff) {
      notes.push(`${c.name}: younger than ${REVIEW_MIN_AGE_DAYS} days, not reviewed.`);
      continue;
    }
    const mine = await db
      .select()
      .from(posts)
      .where(and(eq(posts.organizationId, org.id), eq(posts.campaignId, c.id), eq(posts.status, "published")));
    if (mine.length < REVIEW_MIN_POSTS) {
      notes.push(`${c.name}: ${mine.length} published posts (need ${REVIEW_MIN_POSTS}), not reviewed.`);
      continue;
    }
    const baselineRows = (
      await db
        .select()
        .from(posts)
        .where(and(eq(posts.organizationId, org.id), eq(posts.productId, input.productId), eq(posts.status, "published"), isNotNull(posts.publishedAt), gte(posts.publishedAt, baselineFrom)))
    ).filter((p) => p.campaignId !== c.id);
    const verdict = judgeCampaign(
      await statsFor(db, org.id, mine, conversionsTracked),
      await statsFor(db, org.id, baselineRows, conversionsTracked),
    );
    if (verdict.kind === "insufficient") {
      notes.push(`${c.name}: not enough data to judge (${verdict.reason}). Nothing changed.`);
      continue;
    }
    if (verdict.kind === "fine") {
      notes.push(`${c.name}: results are in line with the product's normal range.`);
      continue;
    }
    const auth = await authorize(db, org, "campaign_pause", { now });
    const base = {
      organizationId: org.id,
      productId: input.productId,
      actor: "orchestrator",
      category: "campaign_pause",
      action: "campaign.pause",
      subjectType: "campaign",
      subjectId: c.id,
      rationale: `Campaign "${c.name}" has run ${Math.round((now.getTime() - started.getTime()) / DAY)} days with ${mine.length} published posts, and its measured results are below ${REVIEW_THRESHOLD * 100}% of this product's median over the previous ${REVIEW_BASELINE_DAYS} days on every collected metric.`,
      inputs: { campaignId: c.id, ...verdict.detail },
      policyDecision: auth.decision,
    };
    if (auth.decision === "allow") {
      const res = await db
        .update(campaigns)
        .set({ status: "paused" })
        .where(and(eq(campaigns.id, c.id), eq(campaigns.organizationId, org.id), eq(campaigns.status, "active")))
        .returning({ id: campaigns.id });
      if (res.length) {
        paused++;
        await recordDecisionOnce(db, { ...base, outcome: "done" }, 0);
        notes.push(`${c.name}: paused (results far below the product's median).`);
      }
    } else if (auth.decision === "approval") {
      await recordDecisionOnce(db, { ...base, outcome: NEEDS_APPROVAL });
      notes.push(`${c.name}: weak results; pausing waits for your approval in Decisions.`);
    } else {
      await recordDecisionOnce(db, { ...base, outcome: `blocked: ${auth.explanation}` });
      notes.push(`${c.name}: weak results, but policy does not allow pausing (${auth.reasons.join(" ")}).`);
    }
  }
  const summary = active.length === 0 ? "No active campaigns to review." : `Reviewed ${active.length} active campaign(s); paused ${paused}. ${notes.join(" ")}`;
  return { summary, created: paused, usedAi: false, costMicros: 0 };
}
