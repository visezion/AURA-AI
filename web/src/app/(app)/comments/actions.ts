"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDb } from "@/db";
import { organizations, socialComments, type SocialRepliesSettings } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { loadConnector } from "@/server/connectors/registry";
import { enqueue } from "@/server/jobs/queue";
import { MAX_REPLIES_PER_DAY, checkReplyText, sendReply } from "@/server/social/replies";

export type CommentActionState = { ok: boolean; message: string } | null;

export async function saveReplySettings(formData: FormData): Promise<void> {
  const s = await requireSession("admin");
  const current = (s.organization.socialReplies ?? {}) as SocialRepliesSettings;
  const perDay = Math.round(Number(formData.get("perDay")));
  const next: SocialRepliesSettings = {
    ...current,
    enabled: formData.get("enabled") === "on",
    perDay: Number.isFinite(perDay) && perDay >= 1 ? Math.min(MAX_REPLIES_PER_DAY, perDay) : current.perDay,
  };
  const db = await getDb();
  await db.update(organizations).set({ socialReplies: next }).where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "organization.social_replies.changed", "", { enabled: next.enabled, perDay: next.perDay ?? null });
  revalidatePath("/comments");
}

/** Reads new comments now instead of waiting for the hourly run. */
export async function checkCommentsNow(): Promise<void> {
  const s = await requireSession("editor");
  const db = await getDb();
  const id = await enqueue(
    db,
    "social.replies",
    { organizationId: s.organization.id },
    { organizationId: s.organization.id, idempotencyKey: `social.replies:manual:${s.organization.id}:${Math.floor(Date.now() / 120_000)}`, priority: 5, maxAttempts: 1, timeoutSeconds: 900 },
  );
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "social_replies.check_now", "", { jobId: id, alreadyQueued: id === null });
  revalidatePath("/comments");
}

/** Posts a held reply (as written or edited by a person). */
export async function sendHeldReply(_prev: CommentActionState, formData: FormData): Promise<CommentActionState> {
  const s = await requireSession("editor");
  const id = Number(formData.get("id"));
  const text = String(formData.get("reply") ?? "").trim();
  const db = await getDb();
  const [c] = await db.select().from(socialComments).where(and(eq(socialComments.id, id), eq(socialComments.organizationId, s.organization.id)));
  if (!c) return { ok: false, message: "That comment is gone." };
  if (c.status === "replied") return { ok: true, message: "Already answered." };
  // A person wrote or approved it, so links and handles are their call; length and blank replies still matter.
  const check = checkReplyText(text, { channel: c.channel, recent: [] });
  if (!check.ok && /empty|longer/.test(check.why)) return { ok: false, message: `Not sent: ${check.why}.` };
  const loaded = await loadConnector(db, s.organization.id, c.connectorId);
  const pub = loaded?.publishing;
  if (!pub?.replyToComment || !loaded) return { ok: false, message: "That account is not connected any more." };
  const sent = await sendReply(db, c, check.ok ? check.text : text, pub, loaded.row.kind, `user:${s.user.id}`);
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "social_replies.send", String(c.id), { ok: sent.ok });
  revalidatePath("/comments");
  return sent.ok ? { ok: true, message: "Reply posted." } : { ok: false, message: sent.message };
}

export async function dismissComment(formData: FormData): Promise<void> {
  const s = await requireSession("editor");
  const id = Number(formData.get("id"));
  const db = await getDb();
  await db
    .update(socialComments)
    .set({ status: "skipped", reason: "Dismissed by a person." })
    .where(and(eq(socialComments.id, id), eq(socialComments.organizationId, s.organization.id)));
  revalidatePath("/comments");
}
