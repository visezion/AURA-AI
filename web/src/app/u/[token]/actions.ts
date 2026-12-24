"use server";

import { redirect } from "next/navigation";
import { getDb } from "@/db";
import { unsubscribeByToken } from "@/server/unsubscribe";

export async function unsubscribeAction(formData: FormData): Promise<void> {
  const token = String(formData.get("token") ?? "");
  const db = await getDb();
  const ok = await unsubscribeByToken(db, token);
  redirect(`/u/${encodeURIComponent(token)}?done=${ok ? "1" : "0"}`);
}
