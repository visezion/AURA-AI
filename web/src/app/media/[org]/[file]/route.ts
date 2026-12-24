import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { getSystemDb } from "@/db";
import { EXT_MIME, MEDIA_FILE_RE, MEDIA_ORG_RE, assetFilePath, findServable } from "@/server/creative/storage";

export const dynamic = "force-dynamic";

const NOT_FOUND = () => new Response("Not found", { status: 404, headers: { "X-Content-Type-Options": "nosniff" } });

/**
 * Public media: /media/<orgId>/<sha256>.<ext>. Only generated or owned marketing assets with status "ready"
 * are served; the name must match the strict pattern, so no path can leave the organisation's folder.
 */
export async function GET(req: Request, ctx: { params: Promise<{ org: string; file: string }> }): Promise<Response> {
  const { org, file } = await ctx.params;
  if (!MEDIA_ORG_RE.test(org) || !MEDIA_FILE_RE.test(file)) return NOT_FOUND();
  const orgId = Number(org);
  const db = await getSystemDb();
  const asset = await findServable(db, orgId, file);
  if (!asset) return NOT_FOUND();
  const full = assetFilePath(orgId, file);
  let size: number;
  try {
    size = (await fs.stat(full)).size;
  } catch {
    return NOT_FOUND();
  }
  const type = EXT_MIME[file.split(".")[1]!]!;
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
    // SVG opened directly must not run anything.
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    "Cross-Origin-Resource-Policy": "cross-origin",
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    start = Math.max(0, start);
    end = Math.min(size - 1, end);
    if (start > end || start >= size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    const stream = Readable.toWeb(createReadStream(full, { start, end })) as ReadableStream;
    return new Response(stream, { status: 206, headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) } });
  }
  const stream = Readable.toWeb(createReadStream(full)) as ReadableStream;
  return new Response(stream, { status: 200, headers: { ...headers, "Content-Length": String(size) } });
}
