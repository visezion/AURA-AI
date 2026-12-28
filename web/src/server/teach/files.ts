import fs from "node:fs/promises";
import path from "node:path";
import { orgDir } from "../creative/storage";

/** Largest document (PDF, EPUB, DOCX, text) and audio/video file accepted. Whisper's own limit is 25 MB. */
export const MAX_DOC_BYTES = 40 * 1024 * 1024;
export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
/** Longest pasted text (characters). */
export const MAX_PASTED_CHARS = 200_000;

/** Extensions accepted per kind. The file's real type is checked from its first bytes as well. */
export const DOC_EXTS = ["pdf", "epub", "docx", "txt", "md"] as const;
export const MEDIA_EXTS = ["mp3", "m4a", "mp4", "webm", "wav"] as const;

export function extOf(fileName: string): string {
  const m = /\.([a-z0-9]{1,5})$/i.exec(fileName.trim());
  return m ? m[1]!.toLowerCase() : "";
}

/**
 * Where an uploaded or pasted source waits for the job: <data>/assets/<org>/teach/<sourceId>.<ext>. Deleted once read
 * successfully, or when the source is removed.
 */
export function teachFilePath(organizationId: number, sourceId: number, ext: string): string {
  if (!Number.isSafeInteger(sourceId) || sourceId <= 0) throw new Error("Invalid source id");
  if (!/^[a-z0-9]{1,5}$/.test(ext)) throw new Error("Invalid file type");
  return path.join(orgDir(organizationId), "teach", `${sourceId}.${ext}`);
}

export async function writeTeachFile(organizationId: number, sourceId: number, ext: string, bytes: Uint8Array): Promise<void> {
  const target = teachFilePath(organizationId, sourceId, ext);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, bytes);
}

export async function removeTeachFile(organizationId: number, sourceId: number, ext: string): Promise<void> {
  await fs.rm(teachFilePath(organizationId, sourceId, ext), { force: true }).catch(() => {});
}
