"use server";

import { redirect } from "next/navigation";
import { getSystemDb } from "@/db";
import { unsubscribeOutreach } from "@/server/acquisition/unsubscribe";

export async function unsubscribeBusinessAction(formData: FormData): Promise<void> {
  const token = String(formData.get("token") ?? "");
  const r = await unsubscribeOutreach(await getSystemDb(), token);
  redirect(`/b/u/${encodeURIComponent(token)}?done=${r.ok ? "1" : "0"}`);
}
