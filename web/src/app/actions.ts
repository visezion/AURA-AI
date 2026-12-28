"use server";

import { productBrief } from "@/server/agents/framework";

import { and, eq } from "drizzle-orm";
import { AUDIENCE_ZONES } from "@/server/timing";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getDb, getSystemDb } from "@/db";
import { CHANNELS, OBJECTIVE_METRICS, campaigns, conversions, leads, objectives, pages, posts, products } from "@/db/schema";
import { ANGLES, generatePost } from "@/lib/generate";
import { recordDaily } from "@/server/analytics";
import { audit } from "@/server/audit";
import { requestMeta, requireSession } from "@/server/auth";
import type { SessionContext } from "@/server/auth-core";
import { loadPostMedia, parsePostMedia, postMediaRef, withPostMedia } from "@/server/connectors/media";
import { rateLimit } from "@/server/rate-limit";
import { recordSignupConversion } from "@/server/revenue/record";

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

const who = (s: SessionContext) => ({ type: "user" as const, id: String(s.user.id) });

/* ---------- products ---------- */

const productSchema = z.object({
  name: str(120).min(1, "Name is required"),
  url: optionalUrl,
  tagline: str(200),
  description: str(2000),
  audience: str(500),
  audienceZone: z
    .string()
    .optional()
    .transform((v) => (v && AUDIENCE_ZONES.some((zn) => zn.key === v) ? v : "worldwide")),
  tone: str(120),
});

export async function createProduct(formData: FormData) {
  const s = await requireSession("editor");
  const data = productSchema.parse(Object.fromEntries(formData));
  const db = await getDb();
  let slug = slugify(data.name);
  const clash = await db.select({ id: products.id }).from(products).where(eq(products.slug, slug));
  if (clash.length) slug = `${slug}-${Date.now().toString(36)}`;
  const [row] = await db
    .insert(products)
    .values({ ...data, tone: data.tone || "professional", slug, organizationId: s.organization.id })
    .returning({ id: products.id });
  await audit(db, s.organization.id, who(s), "product.created", `product:${row.id}`, { name: data.name });
  refresh();
  redirect(`/products/${row.id}`);
}

export async function updateProduct(id: number, formData: FormData) {
  const s = await requireSession("editor");
  const data = productSchema.parse(Object.fromEntries(formData));
  const db = await getDb();
  await db
    .update(products)
    .set({ ...data, tone: data.tone || "professional" })
    .where(and(eq(products.id, id), eq(products.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "product.updated", `product:${id}`);
  refresh();
}

export async function deleteProduct(id: number) {
  const s = await requireSession("admin");
  const db = await getDb();
  await db.delete(products).where(and(eq(products.id, id), eq(products.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "product.deleted", `product:${id}`);
  refresh();
  redirect("/products");
}

const autonomySchema = z.object({
  autonomous: z.boolean(),
  cycleDays: z.coerce.number().int().min(1).max(90),
  postsPerCycle: z.coerce.number().int().min(1).max(30),
});

export async function setProductAutonomy(productId: number, formData: FormData) {
  const s = await requireSession("admin");
  const data = autonomySchema.parse({
    autonomous: formData.get("autonomous") === "on",
    cycleDays: formData.get("cycleDays"),
    postsPerCycle: formData.get("postsPerCycle"),
  });
  const db = await getDb();
  await db
    .update(products)
    .set(data)
    .where(and(eq(products.id, productId), eq(products.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "product.autonomy.updated", `product:${productId}`, data);
  refresh();
}

/* ---------- objectives ---------- */

const objectiveSchema = z.object({
  title: str(160).min(1, "Give the objective a title"),
  metric: z.enum(OBJECTIVE_METRICS),
  target: z.coerce.number().int().min(1).max(10_000_000),
  periodDays: z.coerce.number().int().min(1).max(365),
});

export async function createObjective(productId: number, formData: FormData) {
  const s = await requireSession("editor");
  const data = objectiveSchema.parse(Object.fromEntries(formData));
  const db = await getDb();
  const [product] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.organizationId, s.organization.id)));
  if (!product) throw new Error("Product not found");
  const [row] = await db
    .insert(objectives)
    .values({ ...data, productId, organizationId: s.organization.id })
    .returning({ id: objectives.id });
  await audit(db, s.organization.id, who(s), "objective.created", `objective:${row.id}`, data);
  refresh();
}

export async function setObjectiveStatus(id: number, status: "active" | "paused" | "done") {
  const s = await requireSession("editor");
  const db = await getDb();
  await db
    .update(objectives)
    .set({ status })
    .where(and(eq(objectives.id, id), eq(objectives.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "objective.status", `objective:${id}`, { status });
  refresh();
}

export async function deleteObjective(id: number) {
  const s = await requireSession("editor");
  const db = await getDb();
  await db.delete(objectives).where(and(eq(objectives.id, id), eq(objectives.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "objective.deleted", `objective:${id}`);
  refresh();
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
  const s = await requireSession("editor");
  const data = campaignSchema.parse({
    ...Object.fromEntries(formData),
    channels: formData.getAll("channels"),
  });
  const db = await getDb();
  const [product] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.id, data.productId), eq(products.organizationId, s.organization.id)));
  if (!product) throw new Error("Product not found");
  const [row] = await db
    .insert(campaigns)
    .values({
      ...data,
      organizationId: s.organization.id,
      startDate: data.startDate || null,
      endDate: data.endDate || null,
      status: "planned",
    })
    .returning({ id: campaigns.id });
  await audit(db, s.organization.id, who(s), "campaign.created", `campaign:${row.id}`, { name: data.name });
  refresh();
}

export async function setCampaignStatus(id: number, status: "planned" | "active" | "done") {
  const s = await requireSession("editor");
  const db = await getDb();
  await db
    .update(campaigns)
    .set({ status })
    .where(and(eq(campaigns.id, id), eq(campaigns.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "campaign.status", `campaign:${id}`, { status });
  refresh();
}

export async function deleteCampaign(id: number) {
  const s = await requireSession("editor");
  const db = await getDb();
  await db.delete(campaigns).where(and(eq(campaigns.id, id), eq(campaigns.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "campaign.deleted", `campaign:${id}`);
  refresh();
}

/* ---------- posts ---------- */

const idSchema = z.coerce.number().int().positive();

export async function generateDraft(formData: FormData) {
  const s = await requireSession("editor");
  const input = z
    .object({
      productId: idSchema,
      campaignId: z.union([idSchema, z.literal("")]).default(""),
      channel: z.enum(CHANNELS),
      angle: z.enum(ANGLES),
    })
    .parse(Object.fromEntries(formData));
  const db = await getDb();
  const orgId = s.organization.id;
  const [product] = await db
    .select()
    .from(products)
    .where(and(eq(products.id, input.productId), eq(products.organizationId, orgId)));
  if (!product) throw new Error("Product not found");
  let campaignId: number | null = null;
  if (input.campaignId !== "") {
    const [c] = await db
      .select({ id: campaigns.id })
      .from(campaigns)
      .where(and(eq(campaigns.id, input.campaignId), eq(campaigns.organizationId, orgId), eq(campaigns.productId, product.id)));
    if (!c) throw new Error("Campaign not found");
    campaignId = c.id;
  }
  const { body, source } = await generatePost(product, input.channel, input.angle, { db, organizationId: orgId, facts: await productBrief(db, orgId, product) });
  const [row] = await db
    .insert(posts)
    .values({
      organizationId: orgId,
      productId: product.id,
      campaignId,
      channel: input.channel,
      body,
      source,
      status: "draft",
    })
    .returning({ id: posts.id });
  await audit(db, orgId, who(s), "post.drafted", `post:${row.id}`, { channel: input.channel, source });
  refresh();
}

export async function createManualPost(formData: FormData) {
  const s = await requireSession("editor");
  const input = z
    .object({ productId: idSchema, channel: z.enum(CHANNELS), body: str(20000).min(1, "Write something first") })
    .parse(Object.fromEntries(formData));
  const db = await getDb();
  const [product] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.id, input.productId), eq(products.organizationId, s.organization.id)));
  if (!product) throw new Error("Product not found");
  const [row] = await db
    .insert(posts)
    .values({ ...input, organizationId: s.organization.id, source: "manual", status: "draft" })
    .returning({ id: posts.id });
  await audit(db, s.organization.id, who(s), "post.created", `post:${row.id}`, { channel: input.channel });
  refresh();
}

export async function updatePostBody(id: number, formData: FormData) {
  const s = await requireSession("editor");
  const text = str(20000).min(1).parse(formData.get("body"));
  const db = await getDb();
  // The editor shows the text without its [[image:id]] marker; keep whatever is attached.
  const [current] = await db.select({ body: posts.body }).from(posts).where(and(eq(posts.id, id), eq(posts.organizationId, s.organization.id)));
  const ref = current ? postMediaRef(current.body) : null;
  const body = ref && !parsePostMedia(text).assetId ? withPostMedia(text, ref) : text;
  await db.update(posts).set({ body }).where(and(eq(posts.id, id), eq(posts.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "post.updated", `post:${id}`);
  refresh();
}

/** Attach (assetId set) or remove (empty) the image or video of a post. The asset must be a ready one of this organization. */
export async function setPostMedia(id: number, formData: FormData) {
  const s = await requireSession("editor");
  const raw = String(formData.get("assetId") ?? "").trim();
  const db = await getDb();
  const [post] = await db.select({ body: posts.body }).from(posts).where(and(eq(posts.id, id), eq(posts.organizationId, s.organization.id)));
  if (!post) throw new Error("Post not found");
  let body: string;
  if (!raw) body = withPostMedia(post.body, null);
  else {
    const assetId = z.coerce.number().int().positive().parse(raw);
    const m = await loadPostMedia(db, s.organization.id, assetId);
    body = withPostMedia(post.body, { kind: m.kind ?? "image", assetId });
  }
  await db.update(posts).set({ body }).where(and(eq(posts.id, id), eq(posts.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), raw ? "post.media_set" : "post.media_removed", `post:${id}`, raw ? { assetId: Number(raw) } : undefined);
  refresh();
}

export async function schedulePost(id: number, formData: FormData) {
  const s = await requireSession("editor");
  const raw = z.string().min(1, "Pick a date and time").parse(formData.get("scheduledAt"));
  const when = new Date(raw);
  if (Number.isNaN(when.getTime())) throw new Error("Invalid date");
  const db = await getDb();
  await db
    .update(posts)
    .set({ status: "scheduled", scheduledAt: when, lastError: null })
    .where(and(eq(posts.id, id), eq(posts.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "post.scheduled", `post:${id}`, { at: when.toISOString() });
  refresh();
}

export async function unschedulePost(id: number) {
  const s = await requireSession("editor");
  const db = await getDb();
  await db
    .update(posts)
    .set({ status: "draft", scheduledAt: null })
    .where(and(eq(posts.id, id), eq(posts.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "post.unscheduled", `post:${id}`);
  refresh();
}

/** Records that a person posted it themselves (manual publishing). */
export async function markPublished(id: number) {
  const s = await requireSession("editor");
  const db = await getDb();
  await db
    .update(posts)
    .set({ status: "published", publishedAt: new Date(), lastError: null })
    .where(and(eq(posts.id, id), eq(posts.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "post.marked_published", `post:${id}`);
  refresh();
}

export async function deletePost(id: number) {
  const s = await requireSession("editor");
  const db = await getDb();
  await db.delete(posts).where(and(eq(posts.id, id), eq(posts.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "post.deleted", `post:${id}`);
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
      // Hosted page the form was on (re-validated against the database below; the variant is read from the page row).
      page_id: z.coerce.number().int().positive().optional().catch(undefined),
      // Attribution carried from the landing URL (tracked-link code and UTM labels only).
      aura_ref: z.string().trim().regex(/^[0-9A-Za-z]{4,32}$/).optional().catch(undefined),
      utm_source: z.string().trim().max(120).optional().catch(undefined),
      utm_medium: z.string().trim().max(120).optional().catch(undefined),
      utm_campaign: z.string().trim().max(120).optional().catch(undefined),
      utm_content: z.string().trim().max(120).optional().catch(undefined),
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

  const db = await getSystemDb();
  const meta = await requestMeta();
  if (!(await rateLimit(db, `signup:ip:${meta.ip}`, 10, 10 * 60))) {
    return { ok: false, message: "Too many sign-ups from your network. Please try again in a few minutes." };
  }
  const [product] = await db
    .select({ id: products.id, organizationId: products.organizationId })
    .from(products)
    .where(eq(products.slug, slug));
  if (!product) return { ok: false, message: "This page no longer exists." };
  let pageRef: { id: number; variantKey: string } | null = null;
  if (parsed.data.page_id) {
    const [pg] = await db
      .select({ id: pages.id, variantKey: pages.variantKey })
      .from(pages)
      .where(and(eq(pages.id, parsed.data.page_id), eq(pages.productId, product.id), eq(pages.status, "published")));
    if (!pg) return { ok: false, message: "This page is no longer available." };
    pageRef = pg;
  }
  const inserted = await db
    .insert(leads)
    .values({
      organizationId: product.organizationId,
      productId: product.id,
      email: parsed.data.email.toLowerCase(),
      name: parsed.data.name,
      consent: true,
      source: "landing",
    })
    .onConflictDoNothing()
    .returning({ id: leads.id });
  if (inserted.length > 0) {
    await recordDaily(db, product.organizationId, product.id, "signups");
    await audit(db, product.organizationId, { type: "system", id: "landing-page" }, "lead.created", `lead:${inserted[0].id}`, {
      productId: product.id,
    });
    await recordSignupConversion(db, {
      organizationId: product.organizationId,
      productId: product.id,
      leadId: inserted[0].id,
      attribution: {
        auraRef: parsed.data.aura_ref,
        utmSource: parsed.data.utm_source,
        utmMedium: parsed.data.utm_medium,
        utmCampaign: parsed.data.utm_campaign,
        utmContent: parsed.data.utm_content,
      },
    })
      .then(async (conv) => {
        // Link the conversion to the hosted page (and variant, via the note: conversions has no variant column).
        if (!pageRef || conv.duplicate) return;
        await db
          .update(conversions)
          .set({ pageId: pageRef.id, note: pageRef.variantKey ? `variant:${pageRef.variantKey}` : "" })
          .where(eq(conversions.id, conv.id));
      })
      .catch(() => {});
  }
  revalidatePath("/leads");
  revalidatePath("/");
  return { ok: true, message: "Thanks, you're on the list." };
}

export async function deleteLead(id: number) {
  const s = await requireSession("editor");
  const db = await getDb();
  await db.delete(leads).where(and(eq(leads.id, id), eq(leads.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "lead.deleted", `lead:${id}`);
  refresh();
}
