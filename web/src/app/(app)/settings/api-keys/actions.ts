"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { API_SCOPES, createApiKey, revokeApiKey, rotateSigningSecret, type ApiScope } from "@/server/api-keys";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";

export type KeyState = { ok: boolean; message: string; key?: string; signingSecret?: string } | null;

export async function createKeyAction(_prev: KeyState, formData: FormData): Promise<KeyState> {
  const s = await requireSession("admin");
  const parsed = z.object({ name: z.string().trim().min(1, "Give the key a name").max(80) }).safeParse({ name: formData.get("name") });
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the name" };
  const publishable = formData.get("publishable") === "on";
  const scopes = (API_SCOPES as readonly string[]).filter((sc) => sc !== "events:visit" && formData.get(`scope:${sc}`) === "on") as ApiScope[];
  if (!publishable && scopes.length === 0) return { ok: false, message: "Choose at least one scope, or make it a publishable (visit-only) key." };
  const signing = !publishable && formData.get("signing") === "on";
  const db = await getDb();
  const created = await createApiKey(db, s.organization.id, parsed.data.name, scopes, s.user.id, { publishable, signing });
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "api_key.created", `api_key:${created.id}`, {
    name: parsed.data.name,
    prefix: created.prefix,
    scopes: publishable ? ["events:visit"] : scopes,
    publishable,
    signed: !!created.signingSecret,
  });
  revalidatePath("/settings/api-keys");
  return {
    ok: true,
    message: publishable ? "Publishable key created. It can only count visits and is safe to put in your web page." : "Key created. Copy it now; it will not be shown again.",
    key: created.key,
    signingSecret: created.signingSecret,
  };
}

/** Generates a new signing secret for a server key (replaces any previous one). Shown once. */
export async function rotateSecretAction(_prev: KeyState, formData: FormData): Promise<KeyState> {
  const s = await requireSession("admin");
  const keyId = Number(formData.get("keyId"));
  if (!Number.isInteger(keyId) || keyId <= 0) return { ok: false, message: "Unknown key." };
  const db = await getDb();
  const secret = await rotateSigningSecret(db, s.organization.id, keyId);
  if (!secret) return { ok: false, message: "That key cannot have a signing secret (revoked, publishable or not found)." };
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "api_key.signing_secret_rotated", `api_key:${keyId}`);
  revalidatePath("/settings/api-keys");
  return { ok: true, message: "New signing secret generated. Copy it now; it will not be shown again. Events signed with the old secret are now rejected.", signingSecret: secret };
}

export async function revokeKeyAction(keyId: number): Promise<void> {
  const s = await requireSession("admin");
  const db = await getDb();
  if (await revokeApiKey(db, s.organization.id, keyId)) {
    await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "api_key.revoked", `api_key:${keyId}`);
  }
  revalidatePath("/settings/api-keys");
}
