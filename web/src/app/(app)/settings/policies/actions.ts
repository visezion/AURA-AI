"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { POLICY_CATEGORIES, orgPolicies } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { LIMITED_CATEGORIES, hardFloor, stricter } from "@/server/autonomy/authorize";

const schema = z.object({
  category: z.enum(POLICY_CATEGORIES),
  decision: z.enum(["allow", "approval", "deny"]),
  perDay: z.string().trim().max(6).default(""),
});

/** Owner-only. Saves one override. It can never be looser than the hard rules for that category. */
export async function savePolicy(formData: FormData): Promise<void> {
  const { user, organization } = await requireSession("owner");
  const parsed = schema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) throw new Error("Check the policy form.");
  const { category, decision } = parsed.data;
  const floor = hardFloor(organization, category);
  if (floor && stricter(decision, floor.floor) !== decision) throw new Error(`Locked: ${floor.reason}`);
  const limits: Record<string, number> = {};
  if (parsed.data.perDay !== "") {
    if (!LIMITED_CATEGORIES.includes(category)) throw new Error("A daily limit does not apply to this category.");
    const n = Number(parsed.data.perDay);
    if (!Number.isInteger(n) || n < 0 || n > 1000) throw new Error("The daily limit must be a whole number from 0 to 1000.");
    limits.perDay = n;
  }
  const db = await getDb();
  await db
    .insert(orgPolicies)
    .values({ organizationId: organization.id, category, decision, limits, updatedBy: user.id })
    .onConflictDoUpdate({ target: [orgPolicies.organizationId, orgPolicies.category], set: { decision, limits, updatedBy: user.id, updatedAt: new Date() } });
  await audit(db, organization.id, { type: "user", id: String(user.id) }, "policy.update", `policy:${category}`, { decision, limits });
  revalidatePath("/settings/policies");
}

/** Owner-only. Removes one override (field "category") or all of them (no field). */
export async function resetPolicies(formData: FormData): Promise<void> {
  const { user, organization } = await requireSession("owner");
  const db = await getDb();
  const raw = String(formData.get("category") ?? "");
  const one = (POLICY_CATEGORIES as readonly string[]).includes(raw) ? raw : null;
  const removed = await db
    .delete(orgPolicies)
    .where(one ? and(eq(orgPolicies.organizationId, organization.id), eq(orgPolicies.category, one as (typeof POLICY_CATEGORIES)[number])) : eq(orgPolicies.organizationId, organization.id))
    .returning({ id: orgPolicies.id });
  await audit(db, organization.id, { type: "user", id: String(user.id) }, "policy.reset", one ? `policy:${one}` : "policy:all", { removed: removed.length });
  revalidatePath("/settings/policies");
}
