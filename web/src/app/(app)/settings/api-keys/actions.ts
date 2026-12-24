"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { API_SCOPES, createApiKey, revokeApiKey } from "@/server/api-keys";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";

export type KeyState = { ok: boolean; message: string; key?: string } | null;

export async function createKeyAction(_prev: KeyState, formData: FormData): Promise<KeyState> {
  const s = await requireSession("admin");
  const parsed = z.object({ name: z.string().trim().min(1, "Give the key a name").max(80) }).safeParse({ name: formData.get("name") });
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the name" };
  const db = await getDb();
  const created = await createApiKey(db, s.organization.id, parsed.data.name, [...API_SCOPES], s.user.id);
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "api_key.created", `api_key:${created.id}`, {
    name: parsed.data.name,
    prefix: created.prefix,
    scopes: API_SCOPES,
  });
  revalidatePath("/settings/api-keys");
  return { ok: true, message: "Key created. Copy it now; it will not be shown again.", key: created.key };
}

export async function revokeKeyAction(keyId: number): Promise<void> {
  const s = await requireSession("admin");
  const db = await getDb();
  if (await revokeApiKey(db, s.organization.id, keyId)) {
    await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "api_key.revoked", `api_key:${keyId}`);
  }
  revalidatePath("/settings/api-keys");
}
