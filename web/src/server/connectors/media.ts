import fs from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { assets, type Asset } from "@/db/schema";
import { assetFilePath, publicUrl } from "@/server/creative/storage";
import { isPublicBase, publicBase } from "@/server/agents/util";
import { ConnectorError, type PublishMedia } from "./types";

const MARKER = /\[\[\s*(?:video|image|asset)\s*:\s*(\d{1,10})\s*\]\]/i;

/**
 * Posts have no media column, so an image or video is referenced from the post text as [[image:<asset id>]] or
 * [[video:<asset id>]] (or from an action payload `assetId`). The marker is removed from the caption.
 */
export function parsePostMedia(body: string): { text: string; assetId: number | null } {
  const m = body.match(MARKER);
  if (!m) return { text: body.trim(), assetId: null };
  return { text: body.replace(new RegExp(MARKER.source, "gi"), "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(), assetId: Number(m[1]) };
}

/** The attachment currently referenced from a post body (marker kind, assetId), or null. */
export function postMediaRef(body: string): { kind: "image" | "video"; assetId: number } | null {
  const m = body.match(/\[\[\s*(video|image|asset)\s*:\s*(\d{1,10})\s*\]\]/i);
  return m ? { kind: m[1]!.toLowerCase() === "video" ? "video" : "image", assetId: Number(m[2]) } : null;
}

export const postMediaMarker = (kind: "image" | "video", assetId: number) => `[[${kind}:${assetId}]]`;

/** Replaces (or, with null, removes) the media marker in a post body. */
export function withPostMedia(body: string, media: { kind: "image" | "video"; assetId: number } | null): string {
  const text = parsePostMedia(body).text;
  return media ? `${text}

${postMediaMarker(media.kind, media.assetId)}` : text;
}

/**
 * Opens a ready image or video asset of this organization from AURA's own storage (no public URL needed).
 * `only` restricts the type (TikTok needs a video). Alt text comes from the asset title.
 */
export async function loadPostMedia(db: Db, organizationId: number, assetId: number, only?: "image" | "video"): Promise<PublishMedia> {
  const [a] = await db.select().from(assets).where(and(eq(assets.id, assetId), eq(assets.organizationId, organizationId)));
  if (!a || a.status !== "ready") throw new ConnectorError(`Asset ${assetId} was not found in Creative Studio.`, false);
  const kind = a.mime.startsWith("video/") ? "video" : a.mime.startsWith("image/") ? "image" : null;
  if (!kind || (only && kind !== only)) throw new ConnectorError(`Asset ${assetId} is not ${only === "video" ? "a video" : only === "image" ? "an image" : "an image or video"}.`, false);
  const file = assetFilePath(organizationId, a.path);
  const stat = await fs.stat(file).catch(() => null);
  if (!stat) throw new ConnectorError(`The file for asset ${assetId} is missing from storage.`, false);
  return {
    assetId: a.id,
    mime: a.mime,
    size: stat.size,
    kind,
    alt: assetAltText(a),
    width: a.width,
    height: a.height,
    durationMs: a.durationMs,
    ...(isSynthetic(a) ? { synthetic: true } : {}),
    ...(isPublicBase() ? { publicUrl: `${publicBase()}${publicUrl(a)}` } : {}),
    async read(start, end) {
      const h = await fs.open(file, "r");
      try {
        const buf = Buffer.alloc(end - start);
        const { bytesRead } = await h.read(buf, 0, buf.length, start);
        return buf.subarray(0, bytesRead);
      } finally {
        await h.close();
      }
    },
  };
}

/** True when the asset contains AI-made pictures or footage (recorded in its spec when it was made). */
export function isSynthetic(a: Pick<Asset, "spec">): boolean {
  const sp = (a.spec ?? {}) as { aiGenerated?: unknown; aiVideo?: unknown };
  return sp.aiGenerated === true || sp.aiVideo === true;
}

/** Alt text: an explicit spec.alt when present, else the asset title (which names the headline shown in the image). */
export function assetAltText(a: Pick<Asset, "title" | "spec" | "kind">): string {
  const alt = (a.spec as { alt?: unknown } | null)?.alt;
  return (typeof alt === "string" && alt.trim() ? alt.trim() : a.title.trim()).slice(0, 500);
}

export const loadVideoMedia = (db: Db, organizationId: number, assetId: number) => loadPostMedia(db, organizationId, assetId, "video");
