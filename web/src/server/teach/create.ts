import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { products, teachSources, type TeachSourceType } from "@/db/schema";
import { audit } from "../audit";
import { enqueue } from "../jobs/queue";
import { removeTeachFile, writeTeachFile } from "./files";

export type NewTeachSource = {
  organizationId: number;
  userId: number;
  type: TeachSourceType;
  productId: number | null;
  title?: string;
  url?: string;
  fileName?: string;
  /** For file, video and text sources: the bytes the job will read, stored as <sourceId>.<ext> until it has. */
  file?: { ext: string; bytes: Uint8Array };
};

/** True when the product belongs to the organization (a null product means "all products"). */
export async function productInOrg(db: Db, organizationId: number, productId: number | null): Promise<boolean> {
  if (productId === null) return true;
  const [p] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, productId), eq(products.organizationId, organizationId)));
  return !!p;
}

/**
 * Records a teach source, keeps its file for the job, writes the audit entry and queues the reading job.
 * Must run in the organization's tenant context. Returns the source id.
 */
export async function createTeachSource(db: Db, s: NewTeachSource): Promise<number> {
  const [row] = await db
    .insert(teachSources)
    .values({
      organizationId: s.organizationId,
      productId: s.productId,
      type: s.type,
      title: (s.title ?? "").trim().slice(0, 200),
      url: (s.url ?? "").slice(0, 2000),
      fileName: (s.fileName ?? "").slice(0, 255),
      fileSize: s.file?.bytes.length ?? 0,
      createdByUserId: s.userId,
    })
    .returning({ id: teachSources.id });
  const id = row!.id;
  try {
    if (s.file) await writeTeachFile(s.organizationId, id, s.file.ext, s.file.bytes);
    // 15 minutes: up to 12 sequential AI calls plus a possible transcription.
    await enqueue(db, "teach.extract", { sourceId: id }, { organizationId: s.organizationId, timeoutSeconds: 900 });
  } catch (e) {
    await db.delete(teachSources).where(eq(teachSources.id, id));
    if (s.file) await removeTeachFile(s.organizationId, id, s.file.ext);
    throw e;
  }
  await audit(db, s.organizationId, { type: "user", id: String(s.userId) }, "teach.source.add", `teach_source:${id}`, {
    type: s.type,
    productId: s.productId,
    ...(s.url ? { url: s.url.slice(0, 300) } : {}),
    ...(s.fileName ? { fileName: s.fileName, bytes: s.file?.bytes.length ?? 0 } : {}),
  });
  return id;
}
