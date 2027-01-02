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
import { NETWORK_NAMES, NEWS_NETWORKS } from "@/server/shorts/networks";
import { NEWS_CATEGORIES } from "@/server/shorts/script";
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

/** Checks a Cloudflare account ID and token with one small Workers AI request, so a wrong pair is caught when saved. */
async function cloudflareWorks(account: string, token: string): Promise<boolean> {
  try {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/models/search?per_page=1`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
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
  // Cloudflare Workers AI (AI-made backgrounds for post pictures): account ID and token are saved together.
  if (formData.get("cloudflareRemove") === "on") {
    delete footage.cfAccount;
    delete footage.cfToken;
  } else {
    const account = text(formData.get("cfAccount"), 64).replace(/\s/g, "").toLowerCase();
    const token = text(formData.get("cfToken"), 200).replace(/\s/g, "");
    if (account || token) {
      if (!/^[0-9a-f]{32}$/.test(account)) return { ok: false, message: "The Cloudflare account ID is the 32-character code on your Cloudflare dashboard (Workers AI page or the right side of the account home)." };
      if (!/^[A-Za-z0-9_-]{30,200}$/.test(token)) return { ok: false, message: "That does not look like a Cloudflare API token." };
      if (!(await cloudflareWorks(account, token))) return { ok: false, message: "Cloudflare did not accept that account ID and token. Create the token from the \"Workers AI\" template and copy both again." };
      footage.cfAccount = encryptSecret(account);
      footage.cfToken = encryptSecret(token);
    }
  }
  // Which story categories each network gets (checkboxes "net:<network>:<category>").
  let networks = current.networks;
  if (formData.get("networksShown") === "1") {
    networks = {};
    for (const n of NEWS_NETWORKS) networks[n] = NEWS_CATEGORIES.filter((c) => formData.get(`net:${n}:${c}`) === "on");
    if (enabled && !NEWS_NETWORKS.some((n) => networks![n]!.length)) return { ok: false, message: "Tick at least one category for one network, or switch News Shorts off." };
  }
  // Paid AI video clips were removed: drop their old settings when saving.
  const kept: Record<string, unknown> = { ...current };
  delete kept.aiVideo;
  delete kept.aiVideoCapCents;
  const next: NewsShortsSettings = {
    ...kept,
    footage,
    ...(networks ? { networks } : {}),
    enabled,
    voice: voice || undefined,
    channelName: text(formData.get("channelName"), 40) || undefined,
    // Switching on for the first time starts the ramp at its first step.
    perDay: current.perDay ?? NEWS_START,
  };
  const db = await getDb();
  await db.update(organizations).set({ newsShorts: next }).where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "organization.news_shorts.changed", "", { enabled, voice: next.voice ?? null, channelName: next.channelName ?? null, pexels: !!footage.pexels, pixabay: !!footage.pixabay, aiImages: !!footage.cfToken, networks: networks ?? null });
  revalidatePath("/settings/news-shorts");
  // Say which picture sources were just connected or removed, so a key is never entered twice.
  const names = { pexels: "Pexels", pixabay: "Pixabay", cfToken: "AI images (Cloudflare)" } as const;
  const was = current.footage ?? {};
  const added = (Object.keys(names) as (keyof typeof names)[]).filter((k) => footage[k] && footage[k] !== was[k]).map((k) => names[k]);
  const removed = (Object.keys(names) as (keyof typeof names)[]).filter((k) => !footage[k] && was[k]).map((k) => names[k]);
  const keys = [added.length ? `${added.join(", ")} connected.` : "", removed.length ? `${removed.join(", ")} removed.` : ""].filter(Boolean).join(" ");
  const where = networks ? NEWS_NETWORKS.filter((n) => networks![n]?.length).map((n) => NETWORK_NAMES[n]) : ["YouTube Shorts"];
  const status = enabled
    ? `News Shorts are on${where.length ? ` for ${where.join(", ")}` : ""}. Aura makes the next videos within the hour, a few hours before each slot.`
    : "News Shorts are off. Videos already scheduled stay scheduled.";
  return { ok: true, message: keys ? `${keys} ${status}` : status };
}

/** Makes one video now and publishes it as soon as it is ready, instead of waiting for the hourly run. */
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
