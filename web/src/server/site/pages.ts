import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import { experiments, pages, products } from "@/db/schema";
import { publicBase } from "@/server/agents/util";

export type SitePage = typeof pages.$inferSelect;
export type SiteProduct = typeof products.$inferSelect;

/**
 * URL convention: a published page of kind "landing" whose slug is "home" (or equals the product slug)
 * is the product's home at /p/<product-slug>. Every other page lives at /p/<product-slug>/<page-slug>.
 */
export const HOME_SLUG = "home";

export const isHomePage = (product: Pick<SiteProduct, "slug">, page: Pick<SitePage, "kind" | "slug">): boolean =>
  page.kind === "landing" && (page.slug === HOME_SLUG || page.slug === product.slug);

export const pagePath = (product: Pick<SiteProduct, "slug">, page: Pick<SitePage, "kind" | "slug">): string =>
  isHomePage(product, page) ? `/p/${product.slug}` : `/p/${product.slug}/${page.slug}`;

export const absoluteUrl = (path: string): string => `${publicBase()}${path}`;

/** Only published pages that did not fail verification and are hosted by AURA are public. Drafts, review, archived,
 * rejected never are; pages published to WordPress/GitHub/webhook/static live on the owner's site (no duplicate copy here). */
export function isPubliclyVisible(page: Pick<SitePage, "status" | "verification" | "target">): boolean {
  return page.status === "published" && page.verification?.passed !== false && (page.target ?? "aura") === "aura";
}

export async function loadProduct(db: Db, slug: string): Promise<SiteProduct | undefined> {
  const [product] = await db.select().from(products).where(eq(products.slug, slug));
  return product;
}

/**
 * Pages that may be served for (product, slug): the control (variantKey "") plus variants whose
 * experiment is running. Control first. Empty when nothing is published.
 */
export async function loadPublishedCandidates(db: Db, productId: number, slug: string): Promise<SitePage[]> {
  const rows = await db
    .select()
    .from(pages)
    .where(and(eq(pages.productId, productId), eq(pages.slug, slug), eq(pages.status, "published")))
    .orderBy(asc(pages.variantKey));
  const visible = rows.filter(isPubliclyVisible);
  const expIds = [...new Set(visible.filter((p) => p.variantKey !== "" && p.experimentId).map((p) => p.experimentId!))];
  const running = new Set<number>();
  if (expIds.length) {
    const exps = await db
      .select({ id: experiments.id })
      .from(experiments)
      .where(and(inArray(experiments.id, expIds), eq(experiments.productId, productId), eq(experiments.status, "running")));
    for (const e of exps) running.add(e.id);
  }
  return visible.filter((p) => p.variantKey === "" || (p.experimentId != null && running.has(p.experimentId)));
}

/** Random 50/50 (uniform) choice among candidates. No cookies: a returning visitor may see either variant. */
export function pickVariant<T>(candidates: T[], random: () => number = Math.random): T | undefined {
  if (candidates.length <= 1) return candidates[0];
  return candidates[Math.min(candidates.length - 1, Math.floor(random() * candidates.length))];
}

/** The page a request should render, plus the variant it was served. */
export async function resolvePageForRequest(db: Db, productId: number, slug: string, random?: () => number) {
  const candidates = await loadPublishedCandidates(db, productId, slug);
  const page = pickVariant(candidates, random);
  return page ? { page, variantKey: page.variantKey, hasVariants: candidates.length > 1 } : null;
}

/** The product's home landing page (slug "home", else the product slug), if one is published. */
export async function resolveHomeForRequest(db: Db, product: SiteProduct, random?: () => number) {
  for (const slug of [HOME_SLUG, product.slug]) {
    const hit = await resolvePageForRequest(db, product.id, slug, random);
    if (hit && hit.page.kind === "landing") return hit;
  }
  return null;
}

/** Resolves internalLinks to published pages of the same product only. */
export async function loadRelated(db: Db, page: SitePage, product: SiteProduct) {
  const links = page.internalLinks ?? [];
  if (!links.length) return [];
  const rows = await db
    .select()
    .from(pages)
    .where(and(inArray(pages.id, links.map((l) => l.pageId)), eq(pages.productId, product.id), eq(pages.status, "published")));
  const byId = new Map(rows.filter(isPubliclyVisible).map((r) => [r.id, r]));
  return links.flatMap((l) => {
    const target = byId.get(l.pageId);
    return target && target.id !== page.id ? [{ href: pagePath(product, target), anchor: String(l.anchor || target.title).slice(0, 160) }] : [];
  });
}

export type SitemapEntry = { url: string; lastModified: Date };

/** One entry per published slug (variants collapse onto the control). Optionally limited to one product slug. */
export async function listSitemapEntries(db: Db, productSlug?: string): Promise<SitemapEntry[]> {
  const rows = await db
    .select({ page: pages, product: products })
    .from(pages)
    .innerJoin(products, eq(products.id, pages.productId))
    .where(productSlug ? and(eq(pages.status, "published"), eq(products.slug, productSlug)) : eq(pages.status, "published"))
    .orderBy(asc(pages.variantKey));
  const seen = new Map<string, SitemapEntry>();
  for (const { page, product } of rows) {
    if (!isPubliclyVisible(page)) continue;
    const url = absoluteUrl(pagePath(product, page));
    const prev = seen.get(url);
    if (!prev || page.updatedAt > prev.lastModified) seen.set(url, { url, lastModified: page.updatedAt });
  }
  return [...seen.values()];
}
