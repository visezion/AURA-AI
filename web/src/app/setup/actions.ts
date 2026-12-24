"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { getDb } from "@/db";
import { requestMeta, setSessionCookie } from "@/server/auth";
import { checkSetupToken, createFirstOwner, login, userCount, validatePasswordStrength } from "@/server/auth-core";
import { rateLimit } from "@/server/rate-limit";

export type SetupState = { error: string; values?: { organizationName: string; name: string; email: string } } | null;

export async function createOwner(_prev: SetupState, formData: FormData): Promise<SetupState> {
  const raw = (k: string, max = 200) => String(formData.get(k) ?? "").slice(0, max);
  const values = { organizationName: raw("organizationName", 120).trim(), name: raw("name", 120).trim(), email: raw("email", 254).trim() };
  const fail = (error: string): SetupState => ({ error, values });

  const db = await getDb();
  if ((await userCount(db)) > 0) redirect("/login");
  const meta = await requestMeta();
  if (!(await rateLimit(db, `setup:${meta.ip}`, 10, 15 * 60))) return fail("Too many attempts. Wait 15 minutes and try again.");

  if (!values.organizationName) return fail("Enter an organization name.");
  if (!values.name) return fail("Enter your name.");
  if (!z.email().safeParse(values.email).success) return fail("Enter a valid email address.");
  const password = raw("password");
  if (password !== raw("confirm")) return fail("The two passwords do not match.");
  const weak = validatePasswordStrength(password);
  if (weak) return fail(weak);
  if (!(await checkSetupToken(db, raw("token", 100)))) return fail("That setup token is not right. Look for it in the server log.");

  try {
    await createFirstOwner(db, { email: values.email, name: values.name, password, organizationName: values.organizationName });
  } catch (err) {
    return fail(err instanceof Error ? err.message : "Could not create the account.");
  }
  const result = await login(db, values.email, password, meta);
  if (!result.ok) redirect("/login");
  await setSessionCookie(result.token);
  redirect("/");
}
