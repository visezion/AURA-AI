"use server";

import { and, eq, ne } from "drizzle-orm";
import { getDb } from "@/db";
import { sessions, users } from "@/db/schema";
import { audit } from "@/server/audit";
import { validatePasswordStrength } from "@/server/auth-core";
import { requireSession } from "@/server/auth";
import { hashPassword, verifyPassword } from "@/server/crypto";
import { rateLimit } from "@/server/rate-limit";

export type PasswordState = { ok: boolean; message: string } | null;

export async function changePassword(_prev: PasswordState, formData: FormData): Promise<PasswordState> {
  const s = await requireSession();
  const db = await getDb();
  if (!(await rateLimit(db, `password-change:${s.user.id}`, 5, 15 * 60))) {
    return { ok: false, message: "Too many attempts. Try again in 15 minutes." };
  }
  const current = String(formData.get("current") ?? "");
  const next = String(formData.get("next") ?? "");
  const confirm = String(formData.get("confirm") ?? "");
  if (next !== confirm) return { ok: false, message: "The new passwords do not match." };
  const weak = validatePasswordStrength(next);
  if (weak) return { ok: false, message: weak };

  const [user] = await db.select().from(users).where(eq(users.id, s.user.id));
  if (!user || !(await verifyPassword(current, user.passwordHash))) {
    return { ok: false, message: "Your current password is not right." };
  }
  await db.update(users).set({ passwordHash: await hashPassword(next) }).where(eq(users.id, s.user.id));
  // Sign out every other device; this session stays signed in.
  await db.delete(sessions).where(and(eq(sessions.userId, s.user.id), ne(sessions.id, s.sessionId)));
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "password.changed", s.user.email);
  return { ok: true, message: "Password changed. Other devices have been signed out." };
}
