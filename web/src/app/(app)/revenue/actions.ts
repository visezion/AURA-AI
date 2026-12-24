"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { CONVERSION_KINDS, products } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { randomToken } from "@/server/crypto";
import { recordConversion } from "@/server/revenue/record";

export type ManualState = { ok: boolean; message: string } | null;

const schema = z.object({
  productId: z.coerce.number().int().positive(),
  kind: z.enum(CONVERSION_KINDS),
  amount: z.coerce.number().finite().min(0).max(1e12).default(0),
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/, "Currency must be a 3-letter code such as USD"),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date"),
  code: z.string().trim().max(32).optional(),
  note: z.string().trim().max(500).optional(),
});

export async function recordManualConversion(_prev: ManualState, formData: FormData): Promise<ManualState> {
  const s = await requireSession("admin");
  const parsed = schema.safeParse({
    productId: formData.get("productId"),
    kind: formData.get("kind"),
    amount: formData.get("amount") || 0,
    currency: formData.get("currency") || "USD",
    date: formData.get("date"),
    code: formData.get("code") || undefined,
    note: formData.get("note") || undefined,
  });
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the form" };
  const d = parsed.data;
  const occurredAt = new Date(`${d.date}T12:00:00Z`);
  const now = Date.now();
  if (occurredAt.getTime() > now + 86_400_000) return { ok: false, message: "The date cannot be in the future." };
  if (occurredAt.getTime() < now - 400 * 86_400_000) return { ok: false, message: "The date is more than 400 days ago." };
  const db = await getDb();
  const [product] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.id, d.productId), eq(products.organizationId, s.organization.id)));
  if (!product) return { ok: false, message: "Product not found." };
  const res = await recordConversion(db, {
    organizationId: s.organization.id,
    productId: product.id,
    kind: d.kind,
    value: d.amount,
    currency: d.currency,
    occurredAt,
    source: "manual",
    externalId: `manual:${randomToken(9)}`,
    auraRef: d.code,
    note: d.note,
    createdBy: s.user.email,
  });
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "conversion.recorded", `conversion:${res.id}`, {
    kind: d.kind,
    source: "manual",
  });
  revalidatePath("/revenue");
  return { ok: true, message: "Recorded." };
}
