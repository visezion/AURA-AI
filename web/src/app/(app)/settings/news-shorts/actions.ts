"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDb } from "@/db";
import { organizations, type NewsShortsSettings } from "@/db/schema";
import { audit } from "@/server/audit";
import { encryptSecret } from "@/server/crypto";
import { requireSession } from "@/server/auth";
import { enqueue } from "@/server/jobs/queue";
import { NEWS_START } from "@/server/shorts/ramp";
import { VOICES } from "@/server/shorts/voices";

export type NewsShortsState = { ok: boolean; message: string } | null;

const text = (v: FormDataEntryValue | null, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** Tries a key with one small search, so a wrong key is caught when it is saved and not when a video is due. */
async function keyWorks(kind: "pexels" | "pixabay", key: string): Promise<boolean> {
  const url = kind === "pexels" ? "https://api.pexels.com/v1/search?query=city&per_page=1" : `https://pixabay.com/api/?key=${encodeURIComponent(key)}&q=city&per_page=3`;
  try {
    const res = await fetch(url, { headers: kind === "pexels" ? { Authorization: key } : {}, signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

export async function saveNewsShorts(_prev: NewsShortsState, formData: FormData): Promise<NewsShortsState> {
  const s = await requireSession("admin");
  const current = (s.organization.newsShorts ?? {}) as NewsShortsSettings;
  const enabled = formData.get("enabled") === "on";
  const voice = text(formData.get("voice"), 20);
  if (voice && !(VOICES as readonly string[]).includes(voice)) return { ok: false, message: "Choose one of the listed voices." };
  // Footage keys: an empty field keeps the saved key; "remove" deletes it.
  const footage = { ...current.footage };
  for (const kind of ["pexels", "pixabay"] as const) {
    if (formData.get(`${kind}Remove`) === "on") {
      delete footage[kind];
      continue;
    }
    const key = text(formData.get(`${kind}Key`), 120).replace(/\s/g, "");
    if (!key) continue;
    if (!/^[A-Za-z0-9_-]{16,120}$/.test(key)) return { ok: false, message: `That does not look like a ${kind === "pexels" ? "Pexels" : "Pixabay"} API key.` };
    if (!(await keyWorks(kind, key))) return { ok: false, message: `${kind === "pexels" ? "Pexels" : "Pixabay"} did not accept that key. Copy it again from your account's API page.` };
    footage[kind] = encryptSecret(key);
  }
  const next: NewsShortsSettings = {
    ...current,
    footage,
    enabled,
    voice: voice || undefined,
    channelName: text(formData.get("channelName"), 40) || undefined,
    // Switching on for the first time starts the ramp at its first step.
    perDay: current.perDay ?? NEWS_START,
  };
  const db = await getDb();
  await db.update(organizations).set({ newsShorts: next }).where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "organization.news_shorts.changed", "", { enabled, voice: next.voice ?? null, channelName: next.channelName ?? null, pexels: !!footage.pexels, pixabay: !!footage.pixabay });
  revalidatePath("/settings/news-shorts");
  return { ok: true, message: enabled ? "News Shorts are on. Aura makes the next videos within the hour, a few hours before each slot." : "News Shorts are off. Videos already scheduled stay scheduled." };
}

/** Makes one video now for the next slot (or 15 minutes from now), instead of waiting for the hourly run. */
export async function makeNewsShortNow(): Promise<void> {
  const s = await requireSession("editor");
  const db = await getDb();
  const id = await enqueue(
    db,
    "news.shorts",
    { organizationId: s.organization.id, force: true },
    { organizationId: s.organization.id, idempotencyKey: `news.shorts:manual:${s.organization.id}:${Math.floor(Date.now() / 120_000)}`, priority: 5, maxAttempts: 1, timeoutSeconds: 1800 },
  );
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "news_shorts.make_now", "", { jobId: id, alreadyQueued: id === null });
  revalidatePath("/settings/news-shorts");
}
