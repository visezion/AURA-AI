import fs from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { assets } from "@/db/schema";
import { assetFilePath } from "@/server/creative/storage";
import { ConnectorError, type PublishMedia } from "./types";

const MARKER = /\[\[\s*(?:video|asset)\s*:\s*(\d{1,10})\s*\]\]/i;

/**
 * Posts have no media column, so a video is referenced from the post text as [[video:<asset id>]]
 * (or from an action payload `assetId`). The marker is removed from the caption.
 */
export function parsePostMedia(body: string): { text: string; assetId: number | null } {
  const m = body.match(MARKER);
  if (!m) return { text: body.trim(), assetId: null };
  return { text: body.replace(new RegExp(MARKER.source, "gi"), "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(), assetId: Number(m[1]) };
}

/** Opens a ready video asset of this organization from AURA's own storage (no public URL needed). */
export async function loadVideoMedia(db: Db, organizationId: number, assetId: number): Promise<PublishMedia> {
  const [a] = await db.select().from(assets).where(and(eq(assets.id, assetId), eq(assets.organizationId, organizationId)));
  if (!a || a.status !== "ready") throw new ConnectorError(`Video ${assetId} was not found in Creative Studio.`, false);
  if (!a.mime.startsWith("video/")) throw new ConnectorError(`Asset ${assetId} is not a video.`, false);
  const file = assetFilePath(organizationId, a.path);
  const stat = await fs.stat(file).catch(() => null);
  if (!stat) throw new ConnectorError(`The file for video ${assetId} is missing from storage.`, false);
  return {
    assetId: a.id,
    mime: a.mime,
    size: stat.size,
    durationMs: a.durationMs,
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
