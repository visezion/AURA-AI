import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { assets, type Asset, type AssetKind } from "@/db/schema";

/** Allowed stored file types: extension -> mime type. */
export const EXT_MIME: Record<string, string> = {
  png: "image/png",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  vtt: "text/vtt; charset=utf-8",
  srt: "application/x-subrip; charset=utf-8",
};

/** The only file names the system ever stores or serves: <sha256>.<ext>. */
export const MEDIA_FILE_RE = /^[a-f0-9]{64}\.(png|svg|mp4|vtt|srt)$/;
export const MEDIA_ORG_RE = /^[1-9][0-9]{0,9}$/;

export function dataDir(): string {
  return path.resolve(process.env.AURA_DATA_DIR || path.join(process.cwd(), ".data"));
}

export function orgDir(organizationId: number): string {
  if (!Number.isSafeInteger(organizationId) || organizationId <= 0) throw new Error("Invalid organization id");
  return path.join(dataDir(), "assets", String(organizationId));
}

/** Absolute path for a stored file; throws for anything that is not <sha256>.<ext>. */
export function assetFilePath(organizationId: number, file: string): string {
  if (!MEDIA_FILE_RE.test(file)) throw new Error("Invalid asset file name");
  const dir = orgDir(organizationId);
  const full = path.join(dir, file);
  if (path.dirname(full) !== dir) throw new Error("Invalid asset path");
  return full;
}

export const sha256Of = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
export const publicUrl = (a: Pick<Asset, "organizationId" | "path">): string => `/media/${a.organizationId}/${a.path}`;

/** Atomic write (temp file + rename) of content-addressed bytes. */
export async function writeAssetFile(organizationId: number, bytes: Uint8Array, ext: string): Promise<{ sha256: string; file: string }> {
  if (!EXT_MIME[ext]) throw new Error("Unsupported asset type");
  const sha = sha256Of(bytes);
  const file = `${sha}.${ext}`;
  const target = assetFilePath(organizationId, file);
  const dir = orgDir(organizationId);
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.access(target);
    return { sha256: sha, file };
  } catch {
    // not there yet
  }
  const tmp = path.join(dir, `.tmp-${randomBytes(8).toString("hex")}`);
  await fs.writeFile(tmp, bytes);
  await fs.rename(tmp, target);
  return { sha256: sha, file };
}

export type SaveAssetInput = {
  organizationId: number;
  productId: number | null;
  kind: AssetKind;
  title: string;
  ext: string;
  bytes: Uint8Array;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  language?: string;
  spec: Record<string, unknown>;
  license?: "generated" | "owned";
};

/** Writes the file and records the assets row. Returns the existing row when the same bytes are already stored for the product. */
export async function saveAsset(db: Db, input: SaveAssetInput): Promise<{ asset: Asset; created: boolean }> {
  const { sha256, file } = await writeAssetFile(input.organizationId, input.bytes, input.ext);
  const [existing] = await db
    .select()
    .from(assets)
    .where(and(eq(assets.organizationId, input.organizationId), eq(assets.sha256, sha256), eq(assets.kind, input.kind), eq(assets.status, "ready")))
    .limit(1);
  if (existing && existing.productId === input.productId) return { asset: existing, created: false };
  const [row] = await db
    .insert(assets)
    .values({
      organizationId: input.organizationId,
      productId: input.productId,
      kind: input.kind,
      title: input.title.slice(0, 200),
      mime: EXT_MIME[input.ext]!.split(";")[0]!,
      width: input.width ?? null,
      height: input.height ?? null,
      durationMs: input.durationMs ?? null,
      language: input.language ?? "en",
      sizeBytes: input.bytes.byteLength,
      sha256,
      path: file,
      spec: input.spec,
      license: input.license ?? "generated",
      status: "ready",
    })
    .returning();
  return { asset: row!, created: true };
}

export function specHash(spec: unknown): string {
  const stable = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(stable)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, stable(x)]))
        : v;
  return sha256Of(JSON.stringify(stable(spec))).slice(0, 32);
}

/** True when a ready asset with this spec hash already exists for the product. */
export async function assetWithSpecHash(db: Db, organizationId: number, productId: number, hash: string): Promise<Asset | null> {
  const [row] = await db
    .select()
    .from(assets)
    .where(
      and(
        eq(assets.organizationId, organizationId),
        eq(assets.productId, productId),
        eq(assets.status, "ready"),
        sql`${assets.spec} ->> 'specHash' = ${hash}`,
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Looks up a servable asset (ready, matching org and file name). */
export async function findServable(db: Db, organizationId: number, file: string): Promise<Asset | null> {
  if (!MEDIA_FILE_RE.test(file)) return null;
  const [row] = await db
    .select()
    .from(assets)
    .where(and(eq(assets.organizationId, organizationId), eq(assets.path, file), eq(assets.sha256, file.slice(0, 64)), eq(assets.status, "ready")))
    .limit(1);
  return row ?? null;
}
