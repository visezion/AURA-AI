"use server";

import { redirect } from "next/navigation";
import { getDb } from "@/db";
import { requestMeta, setSessionCookie } from "@/server/auth";
import { login } from "@/server/auth-core";

export type AuthState = { error: string; email?: string } | null;

export async function signIn(_prev: AuthState, formData: FormData): Promise<AuthState> {
  const email = String(formData.get("email") ?? "").trim().slice(0, 254);
  const password = String(formData.get("password") ?? "").slice(0, 200);
  if (!email || !password) return { error: "Enter your email and password.", email };
  const db = await getDb();
  const result = await login(db, email, password, await requestMeta());
  if (!result.ok) return { error: result.error, email };
  await setSessionCookie(result.token);
  redirect("/");
}
