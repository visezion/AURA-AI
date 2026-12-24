"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDb } from "@/db";
import { findings, products } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { INTEL_TASKS, queueIntelTask, type IntelTask } from "@/server/intel/tasks";

/** Queues an intelligence task for a product of the signed-in organisation, then returns to `back`. */
export async function queueTask(productId: number, task: string, back: "/market" | "/competitors"): Promise<void> {
  const { user, organization } = await requireSession("admin");
  if (!(INTEL_TASKS as readonly string[]).includes(task)) throw new Error("Unknown task");
  const db = await getDb();
  const [product] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.organizationId, organization.id)));
  if (!product) throw new Error("Product not found");
  const jobId = await queueIntelTask(db, { organizationId: organization.id, productId, task: task as IntelTask });
  if (jobId) await audit(db, organization.id, { type: "user", id: String(user.id) }, "intel.queued", `product:${productId}`, { task });
  revalidatePath(back);
  redirect(`${back}?product=${productId}&notice=${jobId ? "queued" : "already"}`);
}

export async function setFindingStatus(findingId: number, status: "accepted" | "dismissed" | "new"): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  const rows = await db
    .update(findings)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(findings.id, findingId), eq(findings.organizationId, organization.id)))
    .returning({ id: findings.id });
  if (!rows.length) throw new Error("Finding not found");
  await audit(db, organization.id, { type: "user", id: String(user.id) }, `finding.${status}`, `finding:${findingId}`);
  revalidatePath("/market");
  revalidatePath("/competitors");
}
