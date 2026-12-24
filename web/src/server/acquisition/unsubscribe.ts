import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import { businesses, outreachMessages, products } from "@/db/schema";
import { audit } from "../audit";
import { recordDecision } from "../autonomy/decisions";
import { addSuppression, isSuppressed } from "./settings";
import { verifyUnsubscribeToken } from "./tokens";

/** The outreach message a valid token belongs to (with the product name for the confirmation page). */
export async function findOutreachByToken(db: Db, token: string) {
  const id = verifyUnsubscribeToken(token);
  if (!id) return null;
  const [row] = await db
    .select({
      id: outreachMessages.id,
      organizationId: outreachMessages.organizationId,
      businessId: outreachMessages.businessId,
      toAddress: outreachMessages.toAddress,
      productName: products.name,
    })
    .from(outreachMessages)
    .innerJoin(products, eq(products.id, outreachMessages.productId))
    .where(eq(outreachMessages.id, id))
    .limit(1);
  if (!row) return null;
  return { ...row, suppressed: await isSuppressed(db, row.organizationId, row.toAddress) };
}

/** Adds the recipient to the suppression list at once and stops everything queued for that business. Idempotent. */
export async function unsubscribeOutreach(db: Db, token: string): Promise<{ ok: boolean; address?: string }> {
  const msg = await findOutreachByToken(db, token);
  if (!msg) return { ok: false };
  const added = await addSuppression(db, msg.organizationId, msg.toAddress, "unsubscribe");
  await db
    .update(outreachMessages)
    .set({ status: "cancelled", error: "Recipient unsubscribed." })
    .where(and(eq(outreachMessages.businessId, msg.businessId), eq(outreachMessages.organizationId, msg.organizationId), inArray(outreachMessages.status, ["draft", "approved", "queued"])));
  await db
    .update(businesses)
    .set({ status: "not_interested", updatedAt: new Date() })
    .where(and(eq(businesses.id, msg.businessId), eq(businesses.organizationId, msg.organizationId), inArray(businesses.status, ["new", "qualified", "contacted", "replied"])));
  if (added) {
    await audit(db, msg.organizationId, { type: "system", id: "business-unsubscribe" }, "outreach.unsubscribed", `business:${msg.businessId}`, { messageId: msg.id });
    await recordDecision(db, {
      organizationId: msg.organizationId,
      actor: "system",
      category: "outreach_email",
      action: "suppression.add",
      subjectType: "business",
      subjectId: msg.businessId,
      rationale: "The recipient used the unsubscribe link; the address is suppressed and nothing more is sent.",
      inputs: { reason: "unsubscribe" },
      outcome: "done",
    });
  }
  return { ok: true, address: msg.toAddress };
}
