"use server";

import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDb } from "@/db";
import { strategies } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";

const TRANSITIONS = {
  approve: { from: ["draft"], to: "approved", role: "admin" },
  activate: { from: ["approved"], to: "active", role: "admin" },
  complete: { from: ["active"], to: "completed", role: "editor" },
  retire: { from: ["draft", "approved", "active", "completed"], to: "retired", role: "editor" },
} as const;

export async function changeStrategy(strategyId: number, action: keyof typeof TRANSITIONS): Promise<void> {
  const t = TRANSITIONS[action];
  if (!t) throw new Error("Unknown action");
  const s = await requireSession(t.role);
  const db = await getDb();
  const rows = await db
    .update(strategies)
    .set({ status: t.to, updatedAt: new Date() })
    .where(and(eq(strategies.id, strategyId), eq(strategies.organizationId, s.organization.id), inArray(strategies.status, [...t.from])))
    .returning({ id: strategies.id });
  if (!rows.length) throw new Error("This strategy cannot be changed that way right now.");
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, `strategy.${action}`, `strategy:${strategyId}`, { status: t.to });
  revalidatePath("/strategy");
}
