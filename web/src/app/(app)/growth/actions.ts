"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { findings, keywords, listingTargets, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { queueIntelTask } from "@/server/intel/tasks";

const refresh = () => revalidatePath("/growth");
const id = z.coerce.number().int().positive();

const TASKS = { seo: "seo", directories: "directories", community: "community" } as const;

export async function queueGrowthTask(formData: FormData): Promise<void> {
  const { organization } = await requireSession("admin");
  const productId = id.parse(formData.get("productId"));
  const task = z.enum(["seo", "directories", "community"]).parse(formData.get("task"));
  const db = await getDb();
  const [product] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.organizationId, organization.id)));
  if (!product) throw new Error("Product not found.");
  await queueIntelTask(db, { organizationId: organization.id, productId, task: TASKS[task] });
  refresh();
}

export async function setKeywordStatus(formData: FormData): Promise<void> {
  const { organization } = await requireSession("admin");
  const keywordId = id.parse(formData.get("id"));
  const status = z.enum(["candidate", "target", "covered", "dismissed"]).parse(formData.get("status"));
  const db = await getDb();
  await db.update(keywords).set({ status }).where(and(eq(keywords.id, keywordId), eq(keywords.organizationId, organization.id)));
  refresh();
}

export async function setListingStatus(formData: FormData): Promise<void> {
  const { organization } = await requireSession("admin");
  const targetId = id.parse(formData.get("id"));
  const status = z.enum(["submitted", "listed", "rejected", "dismissed", "ready"]).parse(formData.get("status"));
  const rawUrl = String(formData.get("listingUrl") ?? "").trim();
  let listingUrl = "";
  if (rawUrl) {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("The listing URL must start with http:// or https://");
    listingUrl = u.toString().slice(0, 1000);
  }
  if (status === "listed" && !listingUrl) throw new Error("Enter the URL of your live listing.");
  const db = await getDb();
  await db
    .update(listingTargets)
    .set({
      status,
      ...(listingUrl ? { listingUrl } : {}),
      ...(status === "submitted" ? { submittedAt: new Date() } : {}),
    })
    .where(and(eq(listingTargets.id, targetId), eq(listingTargets.organizationId, organization.id)));
  refresh();
}

/** "Done" means a person posted the reply themselves. AURA never posts. */
export async function setCommunityStatus(formData: FormData): Promise<void> {
  const { organization } = await requireSession("admin");
  const findingId = id.parse(formData.get("id"));
  const status = z.enum(["accepted", "dismissed"]).parse(formData.get("status"));
  const db = await getDb();
  await db
    .update(findings)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(findings.id, findingId), eq(findings.organizationId, organization.id), eq(findings.category, "community")));
  refresh();
}
