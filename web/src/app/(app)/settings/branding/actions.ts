"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDb } from "@/db";
import { SOCIAL_NETWORKS, organizations, type BrandingSettings } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";

export type BrandingState = { ok: boolean; message: string } | null;

/** Server Actions accept about 1 MB per request; base64 grows a file by a third. */
const MAX_LOGO_BYTES = 700 * 1024;
const LOGO_TYPES = ["image/png", "image/jpeg", "image/webp"];

const text = (v: FormDataEntryValue | null, max: number) => String(v ?? "").trim().slice(0, max);

function httpsUrl(v: string): string | null {
  if (!v) return "";
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

export async function saveBranding(_prev: BrandingState, formData: FormData): Promise<BrandingState> {
  const s = await requireSession("admin");
  const current = s.organization.branding ?? {};

  const color = text(formData.get("primaryColor"), 7).toLowerCase();
  if (color && !/^#[0-9a-f]{6}$/.test(color)) return { ok: false, message: "Pick a colour, or type it as #RRGGBB." };

  const websiteUrl = httpsUrl(text(formData.get("websiteUrl"), 300));
  if (websiteUrl === null) return { ok: false, message: "The website must be a full address starting with https://" };

  const contactRaw = text(formData.get("contact"), 300);
  const contactIsEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactRaw);
  const contact = contactIsEmail ? contactRaw : httpsUrl(contactRaw);
  if (contact === null) return { ok: false, message: "Contact must be an email address or a web address starting with https://" };

  const socialLinks: NonNullable<BrandingSettings["socialLinks"]> = {};
  for (const n of SOCIAL_NETWORKS) {
    const url = httpsUrl(text(formData.get(`social_${n}`), 300));
    if (url === null) return { ok: false, message: `The ${n} link must be a full address starting with https://` };
    if (url) socialLinks[n] = url;
  }

  let logo = current.logo;
  if (formData.get("removeLogo") === "on") logo = undefined;
  const file = formData.get("logo");
  if (file instanceof File && file.size > 0) {
    if (!LOGO_TYPES.includes(file.type)) return { ok: false, message: "The logo must be a PNG, JPEG or WebP image." };
    if (file.size > MAX_LOGO_BYTES) return { ok: false, message: "The logo is too large: keep it under 700 KB (a 1024×1024 PNG usually is)." };
    logo = { mime: file.type, data: Buffer.from(await file.arrayBuffer()).toString("base64"), updatedAt: new Date().toISOString() };
  }

  const next: BrandingSettings = {
    appName: text(formData.get("appName"), 40) || undefined,
    companyName: text(formData.get("companyName"), 80) || undefined,
    tagline: text(formData.get("tagline"), 80) || undefined,
    primaryColor: color || undefined,
    websiteUrl: websiteUrl || undefined,
    contact: contact || undefined,
    logo,
    socialLinks,
  };

  const db = await getDb();
  await db.update(organizations).set({ branding: next }).where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "organization.branding.changed", "", {
    appName: next.appName ?? null,
    color: next.primaryColor ?? null,
    logo: logo ? "set" : "none",
  });
  revalidatePath("/", "layout");
  return { ok: true, message: "Branding saved. Every page now uses it." };
}

export async function resetBranding(): Promise<void> {
  const s = await requireSession("admin");
  const db = await getDb();
  await db.update(organizations).set({ branding: {} }).where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "organization.branding.reset", "", {});
  revalidatePath("/", "layout");
}
