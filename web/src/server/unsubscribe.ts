import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { leads, products } from "@/db/schema";
import { audit } from "@/server/audit";

export async function findLeadByToken(db: Db, token: string) {
  if (!/^[0-9A-Za-z_-]{8,128}$/.test(token)) return null;
  const [row] = await db
    .select({ id: leads.id, organizationId: leads.organizationId, status: leads.status, productName: products.name })
    .from(leads)
    .innerJoin(products, eq(products.id, leads.productId))
    .where(eq(leads.unsubscribeToken, token))
    .limit(1);
  return row ?? null;
}

/** Returns false when the token is unknown. Idempotent. */
export async function unsubscribeByToken(db: Db, token: string): Promise<boolean> {
  const lead = await findLeadByToken(db, token);
  if (!lead) return false;
  if (lead.status !== "unsubscribed") {
    await db.update(leads).set({ status: "unsubscribed", nextFollowUpAt: null }).where(eq(leads.id, lead.id));
    await audit(db, lead.organizationId, { type: "system", id: "unsubscribe" }, "lead.unsubscribed", `lead:${lead.id}`, {});
  }
  return true;
}
