import type { Page, Product } from "@/db/schema";

type Ld = Record<string, unknown>;
/** Details that may only appear when verified (taken from verified knowledge). */
export type VerifiedSoftwareFacts = { applicationCategory?: string; operatingSystem?: string };

/**
 * Structured data for a page. Only Article / TechArticle / FAQPage / SoftwareApplication, and only fields AURA can stand behind:
 * never aggregateRating, review or offers (no verified data exists for them).
 */
export function buildJsonLd(
  page: Pick<Page, "kind" | "title" | "metaDescription" | "faq" | "publishedAt" | "updatedAt">,
  product: Pick<Product, "name" | "tagline" | "description" | "url">,
  url: string,
  verified: VerifiedSoftwareFacts = {},
): Ld[] {
  const out: Ld[] = [];
  const dates = { datePublished: (page.publishedAt ?? new Date()).toISOString(), dateModified: page.updatedAt.toISOString() };
  if (page.kind === "landing") {
    const app: Ld = { "@context": "https://schema.org", "@type": "SoftwareApplication", name: product.name, description: product.tagline || product.description.slice(0, 300) };
    if (url) app.url = url;
    if (verified.applicationCategory) app.applicationCategory = verified.applicationCategory;
    if (verified.operatingSystem) app.operatingSystem = verified.operatingSystem;
    out.push(app);
  } else if (page.kind !== "faq") {
    out.push({
      "@context": "https://schema.org",
      "@type": page.kind === "tutorial" || page.kind === "docs" ? "TechArticle" : "Article",
      headline: page.title.slice(0, 110),
      description: page.metaDescription,
      ...(url ? { url, mainEntityOfPage: url } : {}),
      ...dates,
      publisher: { "@type": "Organization", name: product.name },
    });
  }
  if (page.faq.length >= 2 || page.kind === "faq") {
    out.push({
      "@context": "https://schema.org",
      "@type": "FAQPage",
      ...(url ? { url } : {}),
      mainEntity: page.faq.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
    });
  }
  return out;
}
