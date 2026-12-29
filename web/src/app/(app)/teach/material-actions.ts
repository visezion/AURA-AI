"use server";

import { revalidatePath } from "next/cache";
import { getDb } from "@/db";
import { requireSession } from "@/server/auth";
import { rateLimit } from "@/server/rate-limit";
import { createTeachSource, productInOrg } from "@/server/teach/create";
import { isYoutubeUrl } from "@/server/teach/extract";
import { MAX_PASTED_CHARS } from "@/server/teach/files";
import { TEACH_STOPPED } from "@/server/teach/ingest";

export type MaterialResult = { ok: boolean; message: string };

const parseProduct = (v: FormDataEntryValue | null): number | null => (/^\d{1,9}$/.test(String(v ?? "")) ? Number(v) : null);

/** Adds a web article or YouTube video as teaching material. Aura reads it in the background and proposes points. */
export async function addTeachLink(formData: FormData): Promise<MaterialResult> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  const raw = String(formData.get("url") ?? "").trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, message: "Enter a full web address, like https://example.com/article." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, message: "Only http and https links can be read." };
  if (organization.emergencyStop) return { ok: false, message: TEACH_STOPPED };
  if (!(await rateLimit(db, `teach-add:${user.id}`, 30, 60 * 60))) return { ok: false, message: "Too many items added. Try again in a little while." };
  const productId = parseProduct(formData.get("productId"));
  if (!(await productInOrg(db, organization.id, productId))) return { ok: false, message: "That product was not found." };
  await createTeachSource(db, {
    organizationId: organization.id,
    userId: user.id,
    type: isYoutubeUrl(raw) ? "youtube" : "article",
    productId,
    title: String(formData.get("title") ?? ""),
    url: url.toString(),
  });
  revalidatePath("/teach");
  return { ok: true, message: "Added. Aura is reading it now; the lessons will appear here for you to approve." };
}

/** Adds pasted text (an article, a transcript, notes) as teaching material. */
export async function addTeachText(formData: FormData): Promise<MaterialResult> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  const title = String(formData.get("title") ?? "").trim().slice(0, 200);
  const text = String(formData.get("text") ?? "").trim();
  if (!title) return { ok: false, message: "Give this text a short title." };
  if (organization.emergencyStop) return { ok: false, message: TEACH_STOPPED };
  if (text.length < 200) return { ok: false, message: "Paste a little more text (at least a few paragraphs) for Aura to learn from." };
  if (text.length > MAX_PASTED_CHARS) return { ok: false, message: `That is too long to paste (the limit is ${MAX_PASTED_CHARS.toLocaleString("en-US")} characters). Upload it as a file instead.` };
  if (!(await rateLimit(db, `teach-add:${user.id}`, 30, 60 * 60))) return { ok: false, message: "Too many items added. Try again in a little while." };
  const productId = parseProduct(formData.get("productId"));
  if (!(await productInOrg(db, organization.id, productId))) return { ok: false, message: "That product was not found." };
  // The text goes to a file the job reads and deletes, not into the job payload.
  await createTeachSource(db, {
    organizationId: organization.id,
    userId: user.id,
    type: "text",
    productId,
    title,
    fileName: `${title.slice(0, 60)}.txt`,
    file: { ext: "txt", bytes: new TextEncoder().encode(text) },
  });
  revalidatePath("/teach");
  return { ok: true, message: "Added. Aura is reading it now; the lessons will appear here for you to approve." };
}
