"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { assets, products } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { checkBrandInput } from "@/server/creative/brand";
import { importSiteBrand } from "@/server/creative/site-brand";
import { generateImage, generateVideo } from "@/server/creative";
import { ASPECTS, IMAGE_ASPECTS, TEMPLATES } from "@/server/creative/og";
import { AD_ANGLES, LANGUAGES } from "@/server/creative/copy";
import { lastAdAngle, nextAdAngle } from "@/server/creative/ad-results";
import { queueIntelTask } from "@/server/intel/tasks";

export type StudioState = { ok: boolean; message: string } | null;

async function ownProduct(db: Awaited<ReturnType<typeof getDb>>, orgId: number, productId: number) {
  const [p] = await db.select().from(products).where(and(eq(products.id, productId), eq(products.organizationId, orgId)));
  if (!p) throw new Error("Product not found.");
  return p;
}

const brandSchema = z.object({
  productId: z.coerce.number().int().positive(),
  primary: z.string().trim(),
  accent: z.string().trim(),
  background: z.string().trim(),
  font: z.string().trim(),
});

export async function saveBrand(_prev: StudioState, form: FormData): Promise<StudioState> {
  const s = await requireSession("admin");
  const parsed = brandSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) return { ok: false, message: "Check the brand fields." };
  const b = parsed.data;
  const problem = checkBrandInput(b);
  if (problem) return { ok: false, message: problem };
  const db = await getDb();
  const p = await ownProduct(db, s.organization.id, b.productId);
  await db
    .update(products)
    .set({ brand: { ...p.brand, primary: b.primary.toLowerCase(), accent: b.accent.toLowerCase(), background: b.background.toLowerCase(), font: b.font, manual: true } })
    .where(and(eq(products.id, p.id), eq(products.organizationId, s.organization.id)));
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "brand.update", `product:${p.id}`);
  revalidatePath("/creative");
  return { ok: true, message: "Brand saved. New assets will use it." };
}

export async function importBrand(_prev: StudioState, form: FormData): Promise<StudioState> {
  const s = await requireSession("admin");
  const db = await getDb();
  const p = await ownProduct(db, s.organization.id, Number(form.get("productId")));
  if (!p.url) return { ok: false, message: "Add the product's website on the Products page first." };
  const r = await importSiteBrand(db, p, { force: true });
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "brand.import", `product:${p.id}`, { found: r.found });
  revalidatePath("/creative");
  return { ok: r.ok, message: r.ok ? `${r.note} New images and videos will use it.` : r.note };
}

export async function queueKit(_prev: StudioState, form: FormData): Promise<StudioState> {
  const s = await requireSession("admin");
  const db = await getDb();
  const p = await ownProduct(db, s.organization.id, Number(form.get("productId")));
  const id = await queueIntelTask(db, { organizationId: s.organization.id, productId: p.id, task: "assets" });
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "creative.kit.queue", `product:${p.id}`);
  revalidatePath("/creative");
  return id ? { ok: true, message: "Kit queued. It appears below when ready (refresh in a minute)." } : { ok: true, message: "A kit is already queued for this hour." };
}

const lines = (v: FormDataEntryValue | null) => String(v ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 5);

export async function generateOne(_prev: StudioState, form: FormData): Promise<StudioState> {
  const s = await requireSession("admin");
  const db = await getDb();
  const p = await ownProduct(db, s.organization.id, Number(form.get("productId")));
  const template = String(form.get("template"));
  const aspect = String(form.get("aspect"));
  if (!(TEMPLATES as readonly string[]).includes(template) || !(IMAGE_ASPECTS as readonly string[]).includes(aspect)) return { ok: false, message: "Choose a template and size." };
  const items = lines(form.get("items"));
  const r = await generateImage(db, s.organization.id, p, {
    template: template as (typeof TEMPLATES)[number],
    aspect: aspect as keyof typeof ASPECTS,
    title: String(form.get("title") ?? "").trim().slice(0, 140) || (template === "headline" ? p.name : undefined),
    subtitle: String(form.get("subtitle") ?? "").trim().slice(0, 200) || undefined,
    bullets: template === "feature" ? items.slice(0, 3) : undefined,
    steps: template === "steps" ? items.slice(0, 4) : undefined,
    stat:
      template === "stat"
        ? { value: String(form.get("statValue") ?? "").trim(), label: String(form.get("statLabel") ?? "").trim(), source: String(form.get("statSource") ?? "").trim() }
        : undefined,
  });
  if (!r.ok) return { ok: false, message: r.error };
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "creative.image", `asset:${r.asset.id}`);
  revalidatePath("/creative");
  return { ok: true, message: r.skipped ? "That image already exists." : "Image created." };
}

export async function makeVideo(_prev: StudioState, form: FormData): Promise<StudioState> {
  const s = await requireSession("admin");
  const db = await getDb();
  const p = await ownProduct(db, s.organization.id, Number(form.get("productId")));
  const format = String(form.get("format"));
  const language = String(form.get("language") || "en");
  if (!["16:9", "9:16", "1:1"].includes(format) || !LANGUAGES[language]) return { ok: false, message: "Choose a format and language." };
  let angle = String(form.get("angle") || "auto");
  let angleReason: string | undefined;
  if (!AD_ANGLES[angle]) {
    const { choice } = await nextAdAngle(db, s.organization.id, p.id, await lastAdAngle(db, s.organization.id, p.id));
    angle = choice.angle;
    angleReason = choice.reason;
  }
  const r = await generateVideo(db, s.organization.id, p, { format: format as "16:9" | "9:16" | "1:1", language, angle, angleReason });
  if (!r.ok) return { ok: false, message: r.error };
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "creative.video", `asset:${r.video.id}`);
  revalidatePath("/creative");
  return { ok: true, message: `${r.skipped ? "That video already exists." : "Video created."} ${angleReason ?? ""} ${r.notes.join(" ")}`.replace(/\s+/g, " ").trim() };
}

export async function archiveAsset(form: FormData): Promise<void> {
  const s = await requireSession("admin");
  const db = await getDb();
  const id = Number(form.get("assetId"));
  await db.update(assets).set({ status: "archived" }).where(and(eq(assets.id, id), eq(assets.organizationId, s.organization.id)));
  await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "creative.archive", `asset:${id}`);
  revalidatePath("/creative");
}
