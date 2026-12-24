"use server";

import { redirect } from "next/navigation";
import { getDb } from "@/db";
import { clearMfaCookie, readMfaCookie, requestMeta, setMfaCookie, setSessionCookie } from "@/server/auth";
import { login, verifySecondFactor } from "@/server/auth-core";

export type AuthState = { error: string; email?: string; step?: "code" } | null;

export async function signIn(_prev: AuthState, formData: FormData): Promise<AuthState> {
  const email = String(formData.get("email") ?? "").trim().slice(0, 254);
  const password = String(formData.get("password") ?? "").slice(0, 200);
  if (!email || !password) return { error: "Enter your email and password.", email };
  const db = await getDb();
  const result = await login(db, email, password, await requestMeta());
  if (!result.ok) {
    if (result.mfaUserId) {
      await setMfaCookie(result.mfaUserId);
      return { error: "", email, step: "code" };
    }
    return { error: result.error, email };
  }
  await clearMfaCookie();
  await setSessionCookie(result.token);
  redirect("/");
}

/** Second step: a 6-digit authenticator code or a one-time recovery code. */
export async function verifyCode(_prev: AuthState, formData: FormData): Promise<AuthState> {
  const userId = await readMfaCookie();
  if (!userId) return { error: "Your sign-in timed out. Enter your password again." };
  const code = String(formData.get("code") ?? "").slice(0, 40);
  if (!code.trim()) return { error: "Enter the code from your authenticator app.", step: "code" };
  const db = await getDb();
  const result = await verifySecondFactor(db, userId, code, await requestMeta());
  if (!result.ok) {
    const expired = result.error === "Start signing in again.";
    return { error: result.error, step: expired ? undefined : "code" };
  }
  await clearMfaCookie();
  await setSessionCookie(result.token);
  redirect("/");
}

export async function cancelMfa(): Promise<void> {
  await clearMfaCookie();
  redirect("/login");
}
