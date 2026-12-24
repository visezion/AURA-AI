"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { opportunities, products } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { INTEL_TASK_INFO, queueIntelTask } from "@/server/intel/tasks";

const id = z.coerce.number().int().positive();

export async function scoreOpportunities(formData: FormData): Promise<void> {
  const s = await requireSession("editor");
  const productId = id.parse(formData.get("productId"));
  const db = await getDb();
  const [p] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, productId), eq(products.organizationId, s.organization.id)));
  if (!p) throw new Error("Product not found");
  if (s.organization.autonomyLevel < INTEL_TASK_INFO.opportunity.minAutonomy) throw new Error("Autonomy level is too low for this task.");
  await queueIntelTask(db, { organizationId: s.organization.id, productId, task: "opportunity" });
  revalidatePath("/opportunities");
}

export async function setOpportunityStatus(opportunityId: number, status: string): Promise<void> {
  const s = await requireSession("editor");
  const next = z.enum(["new", "prioritized", "done", "dismissed"]).parse(status);
  const db = await getDb();
  const rows = await db
    .update(opportunities)
    .set({ status: next, updatedAt: new Date() })
    .where(and(eq(opportunities.id, opportunityId), eq(opportunities.organizationId, s.organization.id)))
    .returning({ id: opportunities.id });
  if (!rows.length) throw new Error("Opportunity not found");
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "opportunity.status.changed", `opportunity:${opportunityId}`, { status: next });
  revalidatePath("/opportunities");
}

export async function draftStrategy(opportunityId: number): Promise<void> {
  const s = await requireSession("editor");
  const db = await getDb();
  const [o] = await db
    .select({ id: opportunities.id, productId: opportunities.productId })
    .from(opportunities)
    .where(and(eq(opportunities.id, opportunityId), eq(opportunities.organizationId, s.organization.id)));
  if (!o) throw new Error("Opportunity not found");
  if (s.organization.autonomyLevel < INTEL_TASK_INFO.strategy.minAutonomy) {
    throw new Error("Drafting strategies needs autonomy level 2 or higher (Settings › Organization).");
  }
  await queueIntelTask(db, { organizationId: s.organization.id, productId: o.productId, task: "strategy", opportunityId: o.id });
  revalidatePath("/opportunities");
  revalidatePath("/strategy");
}
