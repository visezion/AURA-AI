"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDb } from "@/db";
import { productSuggestions, products } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { queueIntelTask } from "@/server/intel/tasks";

export async function generateSuggestions(productId: number): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  const [product] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, productId), eq(products.organizationId, organization.id)));
  if (!product) throw new Error("Product not found");
  const jobId = await queueIntelTask(db, { organizationId: organization.id, productId, task: "product_intel" });
  if (jobId) await audit(db, organization.id, { type: "user", id: String(user.id) }, "intel.queued", `product:${productId}`, { task: "product_intel" });
  revalidatePath("/product-intel");
  redirect(`/product-intel?product=${productId}&notice=${jobId ? "queued" : "already"}`);
}

/** A person decides a suggestion's fate. Nothing else happens: no code, product or price is changed. */
export async function setSuggestionStatus(id: number, status: "new" | "accepted" | "rejected" | "shipped"): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  const rows = await db
    .update(productSuggestions)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(productSuggestions.id, id), eq(productSuggestions.organizationId, organization.id)))
    .returning({ id: productSuggestions.id });
  if (!rows.length) throw new Error("Suggestion not found");
  await audit(db, organization.id, { type: "user", id: String(user.id) }, `product_suggestion.${status}`, `product_suggestion:${id}`);
  revalidatePath("/product-intel");
}
