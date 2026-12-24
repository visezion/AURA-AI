"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { PUBLISH_TARGETS, pages, products } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { queueIntelTask } from "@/server/intel/tasks";
import { publishPage } from "@/server/publishing/publish";
import { verifyAndStore } from "@/server/publishing/verify";
import { refreshInternalLinks } from "@/server/publishing/links";
import { slugify } from "@/server/publishing/text";

const refresh = () => {
  revalidatePath("/publishing");
  revalidatePath("/seo");
};
const id = z.coerce.number().int().positive();

export async function queuePublishingTask(formData: FormData): Promise<void> {
  const { organization } = await requireSession("admin");
  const productId = id.parse(formData.get("productId"));
  const task = z.enum(["content", "landing", "site_maintenance"]).parse(formData.get("task"));
  const db = await getDb();
  const [product] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, productId), eq(products.organizationId, organization.id)));
  if (!product) throw new Error("Product not found.");
  await queueIntelTask(db, { organizationId: organization.id, productId, task });
  refresh();
}

export async function verifyPageAction(formData: FormData): Promise<void> {
  const { organization, user } = await requireSession("admin");
  await verifyAndStore(await getDb(), organization.id, id.parse(formData.get("id")), `user:${user.id}`);
  refresh();
}

/** A person approves and publishes in one step. The target must be AURA, static, or a connection the owner made. */
export async function approveAndPublish(formData: FormData): Promise<void> {
  const { organization, user } = await requireSession("admin");
  const pageId = id.parse(formData.get("id"));
  const [targetRaw, connectorRaw] = String(formData.get("target") ?? "aura").split(":");
  const target = z.enum(PUBLISH_TARGETS).parse(targetRaw);
  const connectorId = connectorRaw ? id.parse(connectorRaw) : null;
  const db = await getDb();
  const [page] = await db.select().from(pages).where(and(eq(pages.id, pageId), eq(pages.organizationId, organization.id)));
  if (!page) throw new Error("Page not found.");
  if (!page.verification?.passed) throw new Error("Only pages that passed verification can be published.");
  await db.update(pages).set({ status: page.status === "published" ? "published" : "approved", target, connectorId, updatedAt: new Date() }).where(eq(pages.id, pageId));
  await audit(db, organization.id, { type: "user", id: String(user.id) }, "page.approved", `page:${pageId}`, { target });
  const res = await publishPage(db, organization.id, pageId, `user:${user.id}`);
  refresh();
  if (!res.ok) throw new Error(res.reason);
}

export async function archivePage(formData: FormData): Promise<void> {
  const { organization, user } = await requireSession("admin");
  const db = await getDb();
  const pageId = id.parse(formData.get("id"));
  const [page] = await db.select({ productId: pages.productId }).from(pages).where(and(eq(pages.id, pageId), eq(pages.organizationId, organization.id)));
  await db.update(pages).set({ status: "archived", updatedAt: new Date() }).where(and(eq(pages.id, pageId), eq(pages.organizationId, organization.id)));
  await audit(db, organization.id, { type: "user", id: String(user.id) }, "page.archived", `page:${pageId}`);
  if (page) await refreshInternalLinks(db, organization.id, page.productId);
  refresh();
}

/** Editing clears the old report and verifies again. */
export async function editPage(formData: FormData): Promise<void> {
  const { organization, user } = await requireSession("admin");
  const pageId = id.parse(formData.get("id"));
  const title = z.string().trim().min(3).max(120).parse(formData.get("title"));
  const metaDescription = z.string().trim().max(160).parse(formData.get("metaDescription") ?? "");
  const rawBody = formData.get("body");
  const db = await getDb();
  const [page] = await db.select().from(pages).where(and(eq(pages.id, pageId), eq(pages.organizationId, organization.id)));
  if (!page) throw new Error("Page not found.");
  const body = page.kind === "landing" || rawBody == null ? page.body : z.string().max(40_000).parse(rawBody);
  const slug = page.status === "published" ? page.slug : slugify(String(formData.get("slug") ?? page.slug)) || page.slug;
  await db
    .update(pages)
    .set({ title, metaDescription, body, slug, verification: null, status: page.status === "published" ? "published" : "draft", version: page.version + 1, updatedAt: new Date() })
    .where(eq(pages.id, pageId));
  await audit(db, organization.id, { type: "user", id: String(user.id) }, "page.edited", `page:${pageId}`);
  await verifyAndStore(db, organization.id, pageId, `user:${user.id}`);
  refresh();
}
