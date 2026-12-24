"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getDb } from "@/db";
import { CHANNELS, campaigns, leads, posts, products } from "@/db/schema";
import { ANGLES, generatePost } from "@/lib/generate";

const str = (max: number) => z.string().trim().max(max);
const optionalUrl = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === "" || /^https?:\/\/\S+$/i.test(v), "Must start with http:// or https://");

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "product"
  );
}

function refresh() {
  revalidatePath("/", "layout");
}

/* ---------- products ---------- */

const productSchema = z.object({
  name: str(120).min(1, "Name is required"),
  url: optionalUrl,
  tagline: str(200),
  description: str(2000),
  audience: str(500),
  tone: str(120),
});

export async function createProduct(formData: FormData) {
  const data = productSchema.parse(Object.fromEntries(formData));
  const db = await getDb();
  let slug = slugify(data.name);
  const clash = await db.select({ id: products.id }).from(products).where(eq(products.slug, slug));
  if (clash.length) slug = `${slug}-${Date.now().toString(36)}`;
  const [row] = await db
    .insert(products)
    .values({ ...data, tone: data.tone || "professional", slug })
    .returning({ id: products.id });
  refresh();
  redirect(`/products/${row.id}`);
}

export async function updateProduct(id: number, formData: FormData) {
  const data = productSchema.parse(Object.fromEntries(formData));
  const db = await getDb();
  await db.update(products).set({ ...data, tone: data.tone || "professional" }).where(eq(products.id, id));
  refresh();
}

export async function deleteProduct(id: number) {
  const db = await getDb();
  await db.delete(products).where(eq(products.id, id));
  refresh();
  redirect("/products");
}

/* ---------- campaigns ---------- */

const campaignSchema = z.object({
  productId: z.coerce.number().int().positive(),
  name: str(160).min(1, "Name is required"),
  goal: str(500),
  channels: z.array(z.enum(CHANNELS)).default([]),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal("")),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal("")),
});

export async function createCampaign(formData: FormData) {
  const data = campaignSchema.parse({
    ...Object.fromEntries(formData),
    channels: formData.getAll("channels"),
  });
  const db = await getDb();
  await db.insert(campaigns).values({
    ...data,
    startDate: data.startDate || null,
    endDate: data.endDate || null,
    status: "planned",
  });
  refresh();
}

export async function setCampaignStatus(id: number, status: "planned" | "active" | "done") {
  const db = await getDb();
  await db.update(campaigns).set({ status }).where(eq(campaigns.id, id));
  refresh();
}

export async function deleteCampaign(id: number) {
  const db = await getDb();
  await db.delete(campaigns).where(eq(campaigns.id, id));
  refresh();
}

/* ---------- posts ---------- */

const idSchema = z.coerce.number().int().positive();

export async function generateDraft(formData: FormData) {
  const input = z
    .object({
      productId: idSchema,
      campaignId: z.union([idSchema, z.literal("")]).default(""),
      channel: z.enum(CHANNELS),
      angle: z.enum(ANGLES),
    })
    .parse(Object.fromEntries(formData));
  const db = await getDb();
  const [product] = await db.select().from(products).where(eq(products.id, input.productId));
  if (!product) throw new Error("Product not found");
  const { body, source } = await generatePost(product, input.channel, input.angle);
  await db.insert(posts).values({
    productId: product.id,
    campaignId: input.campaignId === "" ? null : input.campaignId,
    channel: input.channel,
    body,
    source,
    status: "draft",
  });
  refresh();
}

export async function createManualPost(formData: FormData) {
  const input = z
    .object({ productId: idSchema, channel: z.enum(CHANNELS), body: str(20000).min(1, "Write something first") })
    .parse(Object.fromEntries(formData));
  const db = await getDb();
  await db.insert(posts).values({ ...input, source: "manual", status: "draft" });
  refresh();
}

export async function updatePostBody(id: number, formData: FormData) {
  const body = str(20000).min(1).parse(formData.get("body"));
  const db = await getDb();
  await db.update(posts).set({ body }).where(eq(posts.id, id));
  refresh();
}

export async function schedulePost(id: number, formData: FormData) {
  const raw = z.string().min(1, "Pick a date and time").parse(formData.get("scheduledAt"));
  const when = new Date(raw);
  if (Number.isNaN(when.getTime())) throw new Error("Invalid date");
  const db = await getDb();
  await db.update(posts).set({ status: "scheduled", scheduledAt: when }).where(eq(posts.id, id));
  refresh();
}

export async function unschedulePost(id: number) {
  const db = await getDb();
  await db.update(posts).set({ status: "draft", scheduledAt: null }).where(eq(posts.id, id));
  refresh();
}

/** Records that the owner posted it themselves; this app does not post to social networks. */
export async function markPublished(id: number) {
  const db = await getDb();
  await db
    .update(posts)
    .set({ status: "published", publishedAt: new Date() })
    .where(eq(posts.id, id));
  refresh();
}

export async function deletePost(id: number) {
  const db = await getDb();
  await db.delete(posts).where(eq(posts.id, id));
  refresh();
}

/* ---------- leads (public landing page) ---------- */

export type SignupState = { ok: boolean; message: string; values?: { name: string; email: string } } | null;

export async function signup(slug: string, _prev: SignupState, formData: FormData): Promise<SignupState> {
  const parsed = z
    .object({
      email: z.email("Enter a valid email address").max(254),
      name: str(120).default(""),
      consent: z.literal("on", { error: "Please tick the box to agree to be contacted" }),
      website: z.string().max(0).optional(), // honeypot: real people leave it empty
    })
    .safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    const keep = (k: string) => String(formData.get(k) ?? "").slice(0, 254);
    return {
      ok: false,
      message: parsed.error.issues[0]?.message ?? "Check the form",
      values: { name: keep("name"), email: keep("email") },
    };
  }

  const db = await getDb();
  const [product] = await db.select({ id: products.id }).from(products).where(eq(products.slug, slug));
  if (!product) return { ok: false, message: "This page no longer exists." };
  await db
    .insert(leads)
    .values({
      productId: product.id,
      email: parsed.data.email.toLowerCase(),
      name: parsed.data.name,
      consent: true,
      source: "landing",
    })
    .onConflictDoNothing();
  revalidatePath("/leads");
  revalidatePath("/");
  return { ok: true, message: "Thanks, you're on the list." };
}

export async function deleteLead(id: number) {
  const db = await getDb();
  await db.delete(leads).where(eq(leads.id, id));
  refresh();
}
