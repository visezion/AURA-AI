"use server";

import { promises as fs } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDb } from "@/db";
import { SOCIAL_NETWORKS, organizations, type BrandingSettings } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { orgDir } from "@/server/creative/storage";

export type BrandingState = { ok: boolean; message: string } | null;

/** Server Actions accept about 1 MB per request; base64 grows a file by a third. */
const MAX_LOGO_BYTES = 700 * 1024;
const LOGO_TYPES = ["image/png", "image/jpeg", "image/webp"];

const text = (v: FormDataEntryValue | null, max: number) => String(v ?? "").trim().slice(0, max);

/** Checks the file's first bytes, so a renamed non-image is refused. */
function looksLikeImage(b: Buffer, mime: string): boolean {
  if (mime === "image/png") return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === "image/jpeg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (mime === "image/webp") return b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP";
  return false;
}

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
    const bytes = Buffer.from(await file.arrayBuffer());
    if (!looksLikeImage(bytes, file.type)) return { ok: false, message: "That file is not a valid PNG, JPEG or WebP image." };
    const name = `brand-logo.${file.type.split("/")[1].replace("jpeg", "jpg")}`;
    const dir = orgDir(s.organization.id);
    await fs.mkdir(dir, { recursive: true });
    // Write then rename, so a reader never sees half a file.
    const tmp = path.join(dir, `.tmp-${name}`);
    await fs.writeFile(tmp, bytes);
    await fs.rename(tmp, path.join(dir, name));
    logo = { mime: file.type, file: name, updatedAt: new Date().toISOString() };
  }
  // Remove a replaced or removed logo file.
  if (current.logo?.file && current.logo.file !== logo?.file) await fs.rm(path.join(orgDir(s.organization.id), current.logo.file), { force: true });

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
  const file = s.organization.branding?.logo?.file;
  if (file) await fs.rm(path.join(orgDir(s.organization.id), file), { force: true });
  await db.update(organizations).set({ branding: {} }).where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "organization.branding.reset", "", {});
  revalidatePath("/", "layout");
}
