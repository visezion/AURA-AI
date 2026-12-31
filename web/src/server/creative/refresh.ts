import { and, asc, eq, gte, inArray, like, lte } from "drizzle-orm";
import type { Db } from "@/db";
import { assets, organizations, posts, products } from "@/db/schema";
import { parsePostMedia, withPostMedia } from "../connectors/media";
import { audit } from "../audit";
import { errMessage } from "../agents/util";
import { generateVideo } from "./index";
import type { VideoFormat } from "./video";

/** An ad video made before ads had a narrator and music (its spec has no "narrated" flag). */
export const isStaleAd = (spec: Record<string, unknown>) => spec.template === "ad" && spec.narrated === undefined;

/** How far ahead scheduled posts are looked at, and the soonest one worth re-making (a nearer one could publish mid-render). */
const AHEAD_MS = 48 * 3600_000;
const MIN_LEAD_MS = 10 * 60_000;

export type RefreshRun = { refreshed: number; posts: number; notes: string[] };

/**
 * Re-makes old-style ad videos in posts that have not gone out yet, so everything still to publish has the current
 * look and sound (narration, music, motion). The soonest posts go first, a few videos per run; every scheduled post
 * that used the old video gets the new one. Published posts are never touched.
 */
export async function refreshStaleVideos(db: Db, now = new Date(), opts: { limit?: number; organizationId?: number } = {}): Promise<RefreshRun> {
  const run: RefreshRun = { refreshed: 0, posts: 0, notes: [] };
  const due = await db
    .select({ id: posts.id, organizationId: posts.organizationId, productId: posts.productId, body: posts.body })
    .from(posts)
    .innerJoin(organizations, eq(organizations.id, posts.organizationId))
    .where(
      and(
        eq(posts.status, "scheduled"),
        like(posts.body, "%[[video:%"),
        gte(posts.scheduledAt, new Date(now.getTime() + MIN_LEAD_MS)),
        lte(posts.scheduledAt, new Date(now.getTime() + AHEAD_MS)),
        eq(organizations.paused, false),
        eq(organizations.emergencyStop, false),
        opts.organizationId != null ? eq(posts.organizationId, opts.organizationId) : undefined,
      ),
    )
    .orderBy(asc(posts.scheduledAt))
    .limit(100);
  const ids = [...new Set(due.map((p) => parsePostMedia(p.body).assetId).filter((id): id is number => id !== null))];
  if (!ids.length) return run;
  const rows = await db.select().from(assets).where(inArray(assets.id, ids));
  const stale = ids.map((id) => rows.find((a) => a.id === id)).filter((a): a is NonNullable<typeof a> => !!a && a.kind === "video" && isStaleAd(a.spec));
  for (const old of stale.slice(0, opts.limit ?? 2)) {
    const users = due.filter((p) => p.organizationId === old.organizationId && parsePostMedia(p.body).assetId === old.id);
    const productId = old.productId ?? users[0]?.productId;
    if (!productId) continue;
    const [product] = await db.select().from(products).where(and(eq(products.id, productId), eq(products.organizationId, old.organizationId)));
    if (!product) continue;
    const spec = old.spec as { format?: VideoFormat; angle?: string };
    try {
      const r = await generateVideo(db, old.organizationId, product, { format: spec.format ?? "9:16", language: old.language || "en", angle: spec.angle });
      if (!r.ok) {
        run.notes.push(`video ${old.id}: ${r.error}`);
        continue;
      }
      for (const p of users) {
        await db.update(posts).set({ body: withPostMedia(p.body, { kind: "video", assetId: r.video.id }) }).where(and(eq(posts.id, p.id), eq(posts.organizationId, old.organizationId), eq(posts.status, "scheduled")));
        run.posts++;
      }
      await audit(db, old.organizationId, { type: "agent", id: "creative" }, "video.refreshed", `asset:${old.id}`, { newAsset: r.video.id, posts: users.map((p) => p.id) });
      run.refreshed++;
    } catch (e) {
      run.notes.push(`video ${old.id}: ${errMessage(e).slice(0, 160)}`);
    }
  }
  return run;
}
