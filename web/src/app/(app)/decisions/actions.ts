"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDb } from "@/db";
import { campaigns, decisions } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { NEEDS_APPROVAL, recordDecision, resolveDecision } from "@/server/autonomy/decisions";

/** A person approves a waiting decision. Only "campaign.pause" can be carried out from here; others link to their own page. */
export async function approveDecision(decisionId: number): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  const [d] = await db.select().from(decisions).where(and(eq(decisions.id, decisionId), eq(decisions.organizationId, organization.id)));
  if (!d || d.outcome !== NEEDS_APPROVAL) return;
  if (organization.emergencyStop) throw new Error("Emergency stop is on.");
  if (d.action === "campaign.pause" && d.subjectId != null) {
    await db
      .update(campaigns)
      .set({ status: "paused" })
      .where(and(eq(campaigns.id, d.subjectId), eq(campaigns.organizationId, organization.id), eq(campaigns.status, "active")));
    await resolveDecision(db, organization.id, d.id, `done: approved by user:${user.id}`);
    await recordDecision(db, {
      organizationId: organization.id,
      productId: d.productId,
      actor: `user:${user.id}`,
      category: d.category,
      action: d.action,
      subjectType: d.subjectType,
      subjectId: d.subjectId,
      rationale: `A person approved decision #${d.id}.`,
      inputs: { decisionId: d.id },
      policyDecision: "allow",
      outcome: "done",
    });
  } else {
    await resolveDecision(db, organization.id, d.id, `acknowledged by user:${user.id}`);
  }
  await audit(db, organization.id, { type: "user", id: String(user.id) }, "decision.approve", `decision:${d.id}`, { action: d.action });
  revalidatePath("/decisions");
}

export async function dismissDecision(decisionId: number): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  const ok = await resolveDecision(db, organization.id, decisionId, `dismissed by user:${user.id}`);
  if (ok) await audit(db, organization.id, { type: "user", id: String(user.id) }, "decision.dismiss", `decision:${decisionId}`);
  revalidatePath("/decisions");
}
