"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { queueIntelTask } from "@/server/intel/tasks";
import { syncSearchPerformance } from "@/server/publishing/search-performance";

const id = z.coerce.number().int().positive();

export async function queueSeoTask(formData: FormData): Promise<void> {
  const { organization } = await requireSession("admin");
  const productId = id.parse(formData.get("productId"));
  const task = z.enum(["seo", "content", "site_maintenance"]).parse(formData.get("task"));
  const db = await getDb();
  const [product] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, productId), eq(products.organizationId, organization.id)));
  if (!product) throw new Error("Product not found.");
  await queueIntelTask(db, { organizationId: organization.id, productId, task });
  revalidatePath("/seo");
}

export async function syncSearchNow(formData: FormData): Promise<void> {
  const { organization } = await requireSession("admin");
  const productId = id.parse(formData.get("productId"));
  const db = await getDb();
  const [product] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, productId), eq(products.organizationId, organization.id)));
  if (!product) throw new Error("Product not found.");
  const r = await syncSearchPerformance(db, organization.id, productId);
  if (r.state === "error") throw new Error(r.message);
  revalidatePath("/seo");
}
