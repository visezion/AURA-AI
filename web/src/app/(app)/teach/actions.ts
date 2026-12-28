"use server";

import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { playbookItems, posts, products, teachSources } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { audit } from "@/server/audit";
import { parsePostMedia } from "@/server/connectors/media";
import { enqueue } from "@/server/jobs/queue";
import { extOf, removeTeachFile } from "@/server/teach/files";
import { MAX_POINT_CHARS, addRule } from "@/server/teach/playbook";

const actor = (userId: number) => ({ type: "user" as const, id: String(userId) });

async function ownProductId(db: Awaited<ReturnType<typeof getDb>>, organizationId: number, raw: FormDataEntryValue | null): Promise<number | null> {
  const id = Number(raw);
  if (!raw || !Number.isInteger(id) || id <= 0) return null;
  const [p] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, id), eq(products.organizationId, organizationId)));
  if (!p) throw new Error("That product was not found.");
  return p.id;
}

const RuleText = z.string().trim().min(3, "Write the rule first.").max(MAX_POINT_CHARS, `Keep it under ${MAX_POINT_CHARS} characters.`);

/** "Teach a rule" form: approved straight away, like rules taught in Talk. */
export async function addPlaybookRule(formData: FormData): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const text = RuleText.parse(formData.get("text"));
  const db = await getDb();
  const productId = await ownProductId(db, organization.id, formData.get("productId"));
  const saved = await addRule(db, { organizationId: organization.id, productId, text, createdBy: "user", userId: user.id });
  if (saved) await audit(db, organization.id, actor(user.id), "playbook.rule.added", String(saved.id), { via: "teach" });
  revalidatePath("/teach");
}

export async function updatePlaybookItem(id: number, formData: FormData): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const text = RuleText.parse(formData.get("text"));
  const db = await getDb();
  const rows = await db
    .update(playbookItems)
    .set({ text })
    .where(and(eq(playbookItems.id, id), eq(playbookItems.organizationId, organization.id), inArray(playbookItems.kind, ["rule", "principle"])))
    .returning({ id: playbookItems.id });
  if (rows.length) await audit(db, organization.id, actor(user.id), "playbook.item.edited", String(id));
  revalidatePath("/teach");
}

export async function deletePlaybookItem(id: number): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  const rows = await db
    .delete(playbookItems)
    .where(and(eq(playbookItems.id, id), eq(playbookItems.organizationId, organization.id)))
    .returning({ id: playbookItems.id, kind: playbookItems.kind });
  if (rows.length) await audit(db, organization.id, actor(user.id), "playbook.item.deleted", String(id), { kind: rows[0].kind });
  revalidatePath("/teach");
  revalidatePath("/content");
}

export async function approvePlaybookItem(id: number): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  const rows = await db
    .update(playbookItems)
    .set({ status: "approved" })
    .where(and(eq(playbookItems.id, id), eq(playbookItems.organizationId, organization.id), eq(playbookItems.status, "pending")))
    .returning({ id: playbookItems.id });
  if (rows.length) await audit(db, organization.id, actor(user.id), "playbook.item.approved", String(id));
  revalidatePath("/teach");
}

/** Approves every waiting point, or only the ones from one source. */
export async function approveAllPending(sourceId: number | null): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  const rows = await db
    .update(playbookItems)
    .set({ status: "approved" })
    .where(
      and(
        eq(playbookItems.organizationId, organization.id),
        eq(playbookItems.status, "pending"),
        sourceId != null ? eq(playbookItems.sourceId, sourceId) : undefined,
      ),
    )
    .returning({ id: playbookItems.id });
  if (rows.length) await audit(db, organization.id, actor(user.id), "playbook.items.approved", sourceId != null ? `source:${sourceId}` : "all", { count: rows.length });
  revalidatePath("/teach");
}

/** Deletes a source and the points still waiting from it; approved points stay in the playbook. */
export async function deleteTeachSource(id: number): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  const [source] = await db.select().from(teachSources).where(and(eq(teachSources.id, id), eq(teachSources.organizationId, organization.id)));
  if (!source) return;
  await db
    .delete(playbookItems)
    .where(and(eq(playbookItems.organizationId, organization.id), eq(playbookItems.sourceId, id), eq(playbookItems.status, "pending")));
  // Keep approved points: detach them before the source row (and its cascade) goes.
  await db.update(playbookItems).set({ sourceId: null }).where(and(eq(playbookItems.organizationId, organization.id), eq(playbookItems.sourceId, id)));
  await db.delete(teachSources).where(and(eq(teachSources.id, id), eq(teachSources.organizationId, organization.id)));
  if (source.type === "file" || source.type === "video" || source.type === "text") {
    await removeTeachFile(organization.id, id, source.type === "text" ? "txt" : extOf(source.fileName));
  }
  await audit(db, organization.id, actor(user.id), "teach.source.deleted", String(id), { type: source.type });
  revalidatePath("/teach");
}

/** Reads a failed source again (after fixing the AI setup, for example). */
export async function retryTeachSource(id: number): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  const rows = await db
    .update(teachSources)
    .set({ status: "queued", error: "", finishedAt: null })
    .where(and(eq(teachSources.id, id), eq(teachSources.organizationId, organization.id), eq(teachSources.status, "failed")))
    .returning({ id: teachSources.id });
  if (!rows.length) return;
  await enqueue(db, "teach.extract", { sourceId: id }, { organizationId: organization.id, timeoutSeconds: 900 });
  await audit(db, organization.id, actor(user.id), "teach.source.retried", String(id));
  revalidatePath("/teach");
}

/**
 * Teach by example: "More like this" / "Never like this" on a post. Pressing the same button again
 * removes the mark. The post's text is copied, so the example survives if the post is deleted.
 */
export async function markPostExample(postId: number, kind: "like" | "dislike"): Promise<void> {
  const { user, organization } = await requireSession("editor");
  if (kind !== "like" && kind !== "dislike") throw new Error("Unknown example type.");
  const db = await getDb();
  const [post] = await db.select().from(posts).where(and(eq(posts.id, postId), eq(posts.organizationId, organization.id)));
  if (!post) throw new Error("That post was not found.");
  const existing = await db
    .select()
    .from(playbookItems)
    .where(and(eq(playbookItems.organizationId, organization.id), eq(playbookItems.postId, postId), inArray(playbookItems.kind, ["like", "dislike"])));
  const same = existing.find((e) => e.kind === kind);
  if (existing.length) await db.delete(playbookItems).where(inArray(playbookItems.id, existing.map((e) => e.id)));
  if (!same) {
    const text = parsePostMedia(post.body).text.trim().slice(0, 2000);
    if (text) {
      await db.insert(playbookItems).values({
        organizationId: organization.id,
        productId: post.productId,
        postId,
        kind,
        status: "approved",
        text,
        detail: post.channel,
        createdBy: "example",
        createdByUserId: user.id,
      });
    }
  }
  await audit(db, organization.id, actor(user.id), same ? "playbook.example.removed" : `playbook.example.${kind}`, `post:${postId}`);
  revalidatePath("/content");
  revalidatePath("/teach");
}
