import { and, desc, eq, gte, inArray, like } from "drizzle-orm";
import type { Db } from "@/db";
import { assets, posts, trackedLinks } from "@/db/schema";
import { postMediaRef } from "../connectors/media";
import { AD_ANGLES } from "./copy";

/** How each ad opening has done on published posts. */
export type AngleStat = {
  angle: string;
  /** Published posts that carried an ad with this opening. */
  posts: number;
  /** Of those, posts whose reactions were read back from the platform. */
  measured: number;
  reactions: number;
  clicks: number;
  /** Average score per measured post: reactions + 2 x link clicks. */
  score: number;
};

export type AngleChoice = { angle: string; reason: string; mode: "try" | "best" | "explore" | "rotate" };

/** Results older than this are ignored: audiences and feeds change. */
export const RESULTS_WINDOW_DAYS = 60;
/** Measured posts an opening needs before its average is trusted. */
export const MIN_MEASURED = 2;
/** Share of ads that try another opening even when a winner is known. */
export const EXPLORE_SHARE = 0.2;
/** A click shows more intent than a like. */
const CLICK_WEIGHT = 2;

const sum = (m: Record<string, number> | null): number | null => {
  if (!m) return null;
  const vals = Object.values(m).filter((v) => typeof v === "number" && Number.isFinite(v));
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
};

const ANGLE_KEYS = () => Object.keys(AD_ANGLES);

/** Per-opening results for one product's ad videos (published posts in the last 60 days). */
export async function adAngleStats(db: Db, organizationId: number, productId: number, now = new Date()): Promise<AngleStat[]> {
  const since = new Date(now.getTime() - RESULTS_WINDOW_DAYS * 86_400_000);
  const rows = await db
    .select({ id: posts.id, body: posts.body, metrics: posts.metrics, metricsAt: posts.metricsAt })
    .from(posts)
    .where(
      and(
        eq(posts.organizationId, organizationId),
        eq(posts.productId, productId),
        eq(posts.status, "published"),
        gte(posts.publishedAt, since),
        like(posts.body, "%[[video:%"),
      ),
    )
    .orderBy(desc(posts.publishedAt))
    .limit(500);
  const withVideo = rows
    .map((r) => ({ ...r, ref: postMediaRef(r.body) }))
    .filter((r): r is typeof r & { ref: { kind: "video"; assetId: number } } => r.ref?.kind === "video");

  const videoIds = [...new Set(withVideo.map((r) => r.ref.assetId))];
  const videos = videoIds.length
    ? await db
        .select({ id: assets.id, spec: assets.spec })
        .from(assets)
        .where(and(eq(assets.organizationId, organizationId), inArray(assets.id, videoIds)))
    : [];
  const angleOf = new Map<number, string>();
  for (const v of videos) {
    const sp = v.spec as { template?: string; angle?: string } | null;
    if (sp?.template === "ad" && sp.angle && AD_ANGLES[sp.angle]) angleOf.set(v.id, sp.angle);
  }

  const postIds = withVideo.map((r) => r.id);
  const links = postIds.length
    ? await db
        .select({ postId: trackedLinks.postId, clicks: trackedLinks.clicks })
        .from(trackedLinks)
        .where(and(eq(trackedLinks.organizationId, organizationId), inArray(trackedLinks.postId, postIds)))
    : [];
  const clicksByPost = new Map<number, number>();
  for (const l of links) if (l.postId != null) clicksByPost.set(l.postId, (clicksByPost.get(l.postId) ?? 0) + l.clicks);

  const stats = new Map<string, AngleStat>(ANGLE_KEYS().map((a) => [a, { angle: a, posts: 0, measured: 0, reactions: 0, clicks: 0, score: 0 }]));
  for (const p of withVideo) {
    const angle = angleOf.get(p.ref.assetId);
    if (!angle) continue;
    const s = stats.get(angle)!;
    s.posts += 1;
    const clicks = clicksByPost.get(p.id) ?? 0;
    s.clicks += clicks;
    const reactions = p.metricsAt ? sum(p.metrics) : null;
    if (reactions != null) {
      s.measured += 1;
      s.reactions += reactions;
      s.score += reactions + CLICK_WEIGHT * clicks;
    }
  }
  for (const s of stats.values()) s.score = s.measured ? s.score / s.measured : 0;
  return [...stats.values()];
}

const LABEL: Record<string, string> = {
  pain: "the problem it solves",
  outcome: "the result people want",
  curiosity: "a curious hook",
  howto: "how it works",
  identity: "who it is for",
  myth: "a myth, busted",
  beforeafter: "before and after",
  mistake: "a common mistake",
};
export const angleLabel = (a: string) => LABEL[a] ?? a;

/**
 * Picks the opening for the next ad. Every opening is tried until it has enough measured posts;
 * after that the best average wins most of the time, and one ad in five tries another opening
 * so a weak early result does not lock an opening out. Without any reactions at all it rotates.
 */
export function chooseAdAngle(stats: AngleStat[], lastAngle: string | undefined, rand: () => number = Math.random): AngleChoice {
  const keys = ANGLE_KEYS();
  const byKey = new Map(stats.map((s) => [s.angle, s]));
  const start = keys.indexOf(lastAngle ?? "");
  const order = keys.map((_, i) => keys[(start + 1 + i) % keys.length]!);
  const stat = (k: string) => byKey.get(k) ?? { angle: k, posts: 0, measured: 0, reactions: 0, clicks: 0, score: 0 };

  // An opening whose ads were posted but never measured is waiting for numbers; do not keep making more of it.
  const untried = order.filter((k) => stat(k).measured < MIN_MEASURED && stat(k).posts < MIN_MEASURED);
  if (untried.length) {
    const k = untried[0]!;
    return { angle: k, mode: "try", reason: `Trying the opening "${angleLabel(k)}" (${stat(k).measured} measured post(s) so far; every opening gets ${MIN_MEASURED}).` };
  }
  const trusted = order.map(stat).filter((s) => s.measured >= MIN_MEASURED);
  const best = [...trusted].sort((a, b) => b.score - a.score)[0];
  if (!best || best.score <= 0) {
    const k = order[0]!;
    return { angle: k, mode: "rotate", reason: `No reactions measured yet, so openings take turns: "${angleLabel(k)}" is next.` };
  }
  if (rand() < EXPLORE_SHARE) {
    const others = order.filter((k) => k !== best.angle);
    const k = others[0] ?? best.angle;
    return { angle: k, mode: "explore", reason: `Re-testing "${angleLabel(k)}" (one ad in five tries another opening); the best so far is "${angleLabel(best.angle)}".` };
  }
  return {
    angle: best.angle,
    mode: "best",
    reason: `Using "${angleLabel(best.angle)}": best so far with ${best.score.toFixed(1)} per post (reactions + 2 x link clicks, ${best.measured} measured posts, last ${RESULTS_WINDOW_DAYS} days).`,
  };
}

/** Convenience: stats plus choice for one product. */
export async function nextAdAngle(db: Db, organizationId: number, productId: number, lastAngle: string | undefined, now = new Date()) {
  const stats = await adAngleStats(db, organizationId, productId, now);
  return { stats, choice: chooseAdAngle(stats, lastAngle) };
}

/** Opening of the product's most recent ad video, if any. */
export async function lastAdAngle(db: Db, organizationId: number, productId: number): Promise<string | undefined> {
  const rows = await db
    .select({ spec: assets.spec })
    .from(assets)
    .where(and(eq(assets.organizationId, organizationId), eq(assets.productId, productId), eq(assets.kind, "video")))
    .orderBy(desc(assets.createdAt))
    .limit(20);
  for (const r of rows) {
    const sp = r.spec as { template?: string; angle?: string } | null;
    if (sp?.template === "ad" && sp.angle) return sp.angle;
  }
  return undefined;
}
