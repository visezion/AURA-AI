"use server";

import { redirect } from "next/navigation";
import { getSystemDb } from "@/db";
import { unsubscribeByToken } from "@/server/unsubscribe";

export async function unsubscribeAction(formData: FormData): Promise<void> {
  const token = String(formData.get("token") ?? "");
  const db = await getSystemDb();
  const ok = await unsubscribeByToken(db, token);
  redirect(`/u/${encodeURIComponent(token)}?done=${ok ? "1" : "0"}`);
}
