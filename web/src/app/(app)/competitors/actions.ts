"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDb } from "@/db";
import { competitors, products } from "@/db/schema";
import { cleanWebsite } from "@/server/agents/intel/competitors";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";

const back = (productId: number, q: string) => `/competitors?product=${productId}&${q}`;

export async function decideCompetitor(competitorId: number, decision: "confirmed" | "dismissed" | "candidate"): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  const rows = await db
    .update(competitors)
    .set({ status: decision })
    .where(and(eq(competitors.id, competitorId), eq(competitors.organizationId, organization.id)))
    .returning({ productId: competitors.productId });
  if (!rows.length) throw new Error("Competitor not found");
  await audit(db, organization.id, { type: "user", id: String(user.id) }, `competitor.${decision}`, `competitor:${competitorId}`);
  revalidatePath("/competitors");
}

export async function addCompetitor(productId: number, formData: FormData): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  const [product] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, productId), eq(products.organizationId, organization.id)));
  if (!product) throw new Error("Product not found");
  const name = String(formData.get("name") ?? "").trim().slice(0, 80);
  const website = cleanWebsite(String(formData.get("website") ?? ""));
  if (name.length < 2) redirect(back(productId, `error=${encodeURIComponent("Enter the competitor's name.")}`));
  if (!website) redirect(back(productId, `error=${encodeURIComponent("Enter a valid public website address, like https://example.com.")}`));
  const [row] = await db
    .insert(competitors)
    .values({ organizationId: organization.id, productId, name, website, status: "confirmed", discoveredBy: "user", description: "Added by a person." })
    .onConflictDoUpdate({ target: [competitors.productId, competitors.name], set: { website, status: "confirmed" } })
    .returning({ id: competitors.id });
  await audit(db, organization.id, { type: "user", id: String(user.id) }, "competitor.added", `competitor:${row!.id}`);
  revalidatePath("/competitors");
  redirect(back(productId, "notice=added"));
}
