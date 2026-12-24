"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDb } from "@/db";
import { products } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";

export async function setAppendUtm(productId: number, formData: FormData): Promise<void> {
  const s = await requireSession("admin");
  const appendUtm = formData.get("appendUtm") === "on";
  const db = await getDb();
  await db.update(products).set({ appendUtm }).where(and(eq(products.id, productId), eq(products.organizationId, s.organization.id)));
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "product.append_utm.updated", `product:${productId}`, { appendUtm });
  revalidatePath(`/products/${productId}`);
}
