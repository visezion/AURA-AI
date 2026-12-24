import { and, desc, eq, inArray, like } from "drizzle-orm";
import type { Db } from "@/db";
import { assets, type Post } from "@/db/schema";
import { parsePostMedia } from "../connectors/media";
import { publicUrl } from "./storage";

export type PostMediaView = { id: number; kind: "image" | "video"; title: string; url: string };
export type MediaChoice = PostMediaView & { productId: number | null };

const toView = (a: { id: number; mime: string; title: string; organizationId: number; path: string }): PostMediaView => ({
  id: a.id,
  kind: a.mime.startsWith("video/") ? "video" : "image",
  title: a.title,
  url: publicUrl(a),
});

/** What the post editors show: each post's attached asset and the ready images/videos a person can switch to. */
export async function loadPostMediaViews(db: Db, organizationId: number, list: Pick<Post, "id" | "body">[]): Promise<{ attached: Map<number, PostMediaView>; choices: MediaChoice[] }> {
  const ids = [...new Set(list.map((p) => parsePostMedia(p.body).assetId).filter((x): x is number => !!x))];
  const attachedRows = ids.length
    ? await db.select().from(assets).where(and(eq(assets.organizationId, organizationId), inArray(assets.id, ids), eq(assets.status, "ready")))
    : [];
  const byId = new Map(attachedRows.map((a) => [a.id, toView(a)]));
  const attached = new Map<number, PostMediaView>();
  for (const p of list) {
    const id = parsePostMedia(p.body).assetId;
    const v = id ? byId.get(id) : undefined;
    if (v) attached.set(p.id, v);
  }
  const rows = await db
    .select()
    .from(assets)
    .where(and(eq(assets.organizationId, organizationId), eq(assets.status, "ready"), like(assets.mime, "image/p%")))
    .orderBy(desc(assets.createdAt))
    .limit(40);
  const videos = await db
    .select()
    .from(assets)
    .where(and(eq(assets.organizationId, organizationId), eq(assets.status, "ready"), like(assets.mime, "video/%")))
    .orderBy(desc(assets.createdAt))
    .limit(10);
  const choices = [...rows, ...videos].map((a) => ({ ...toView(a), productId: a.productId }));
  return { attached, choices };
}
