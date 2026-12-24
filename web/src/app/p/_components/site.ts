import type { Metadata } from "next";
import { headers } from "next/headers";
import type { Db } from "@/db";
import { countVisit } from "@/server/site/traffic";
import { absoluteUrl, type SitePage, type SiteProduct } from "@/server/site/pages";

export const ATTR_KEYS = ["aura_ref", "utm_source", "utm_medium", "utm_campaign", "utm_content"] as const;

export type SearchParams = Record<string, string | string[] | undefined>;

export function pickAttribution(sp: SearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ATTR_KEYS) {
    const v = Array.isArray(sp[k]) ? sp[k][0] : sp[k];
    if (v) out[k] = v.slice(0, 120);
  }
  return out;
}

/** Counts a view of a hosted page using request headers (cookieless; errors never break the page). */
export async function trackView(db: Db, product: SiteProduct, page: Pick<SitePage, "id" | "slug" | "variantKey"> | null, sp: SearchParams) {
  const h = await headers();
  const purpose = h.get("purpose") ?? h.get("sec-purpose") ?? "";
  return countVisit(db, {
    organizationId: product.organizationId,
    productId: product.id,
    path: page?.slug ?? "",
    pageId: page?.id ?? 0,
    variantKey: page?.variantKey ?? "",
    query: sp,
    referer: h.get("referer"),
    userAgent: h.get("user-agent"),
    prefetch: /prefetch/i.test(purpose),
  }).catch(() => false);
}

export function pageMetadata(product: SiteProduct, page: SitePage | null, path: string): Metadata {
  const title = page?.title || product.name;
  const description = (page?.metaDescription || product.tagline || "").slice(0, 300) || undefined;
  const url = absoluteUrl(path);
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: { title, description, url, siteName: product.name, type: page && page.kind !== "landing" ? "article" : "website" },
    twitter: { card: "summary_large_image", title, description },
  };
}
