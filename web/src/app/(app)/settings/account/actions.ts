"use server";

import { and, eq, ne } from "drizzle-orm";
import { getDb } from "@/db";
import { sessions, users } from "@/db/schema";
import { audit } from "@/server/audit";
import { revalidatePath } from "next/cache";
import { beginTotpSetup, confirmTotpSetup, disableTotp, revokeOtherSessions, revokeSession, validatePasswordStrength } from "@/server/auth-core";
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

export type TwoFactorState = { ok: boolean; message: string; secret?: string; uri?: string; recoveryCodes?: string[] } | null;

/** Step 1: create a secret (stored encrypted, not active yet) and show it once for the authenticator app. */
export async function startTwoFactor(): Promise<TwoFactorState> {
  const s = await requireSession();
  const db = await getDb();
  if (!(await rateLimit(db, `totp-setup:${s.user.id}`, 10, 15 * 60))) return { ok: false, message: "Too many attempts. Try again in 15 minutes." };
  try {
    const { secret, uri } = await beginTotpSetup(db, s.user.id);
    return { ok: true, message: "", secret, uri };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Could not start setup." };
  }
}

/** Step 2: the first code proves the app is set up. Recovery codes are returned once and never stored in clear. */
export async function confirmTwoFactor(_prev: TwoFactorState, formData: FormData): Promise<TwoFactorState> {
  const s = await requireSession();
  const db = await getDb();
  if (!(await rateLimit(db, `totp-setup:${s.user.id}`, 10, 15 * 60))) return { ok: false, message: "Too many attempts. Try again in 15 minutes." };
  const r = await confirmTotpSetup(db, s.user.id, s.organization.id, String(formData.get("code") ?? "").slice(0, 20));
  if (!r.ok) return { ok: false, message: r.error };
  revalidatePath("/settings/account");
  return { ok: true, message: "Two-factor sign-in is on.", recoveryCodes: r.recoveryCodes };
}

export async function disableTwoFactor(_prev: TwoFactorState, formData: FormData): Promise<TwoFactorState> {
  const s = await requireSession();
  const db = await getDb();
  if (!(await rateLimit(db, `totp-disable:${s.user.id}`, 5, 15 * 60))) return { ok: false, message: "Too many attempts. Try again in 15 minutes." };
  const r = await disableTotp(db, s.user.id, s.organization.id, String(formData.get("password") ?? "").slice(0, 200), String(formData.get("code") ?? ""));
  if (!r.ok) return { ok: false, message: r.error };
  revalidatePath("/settings/account");
  return { ok: true, message: "Two-factor sign-in is off." };
}

/** Signs out every other device or browser; this session stays. */
export async function signOutOtherSessions(): Promise<void> {
  const s = await requireSession();
  const db = await getDb();
  const n = await revokeOtherSessions(db, s.user.id, s.sessionId);
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "sessions.revoked_others", s.user.email, { count: n });
  revalidatePath("/settings/account");
}

/** Revokes one of the user's own other sessions by id. */
export async function revokeOneSession(sessionId: string): Promise<void> {
  const s = await requireSession();
  if (sessionId === s.sessionId) return;
  const db = await getDb();
  const ok = await revokeSession(db, s.user.id, sessionId);
  if (ok) await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "session.revoked", s.user.email);
  revalidatePath("/settings/account");
}
