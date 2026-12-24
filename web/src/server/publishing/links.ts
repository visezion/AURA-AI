import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { pages, type Page } from "@/db/schema";

const STOP = new Set("about after also and are best can does for from get guide how into its not our the their this that what when where which who why will with without you your use using vs alternative alternatives".split(" "));

export function terms(p: Pick<Page, "keyword" | "segment" | "title">): Set<string> {
  return new Set(`${p.keyword} ${p.segment} ${p.title}`.toLowerCase().match(/[a-z][a-z0-9-]{3,}/g)?.filter((w) => !STOP.has(w)) ?? []);
}

/**
 * Up to 3 "Related" links per published page, chosen by overlapping keyword / segment / title terms.
 * Only published pages with a public address are ever linked. Returns how many pages changed.
 */
export async function refreshInternalLinks(db: Db, organizationId: number, productId: number): Promise<number> {
  const published = await db
    .select()
    .from(pages)
    .where(and(eq(pages.organizationId, organizationId), eq(pages.productId, productId), eq(pages.status, "published")));
  const linkable = published.filter((p) => p.publishedUrl && p.variantKey === "");
  const termOf = new Map(linkable.map((p) => [p.id, terms(p)]));
  let changed = 0;
  for (const page of published) {
    const mine = termOf.get(page.id) ?? terms(page);
    const next = linkable
      .filter((o) => o.id !== page.id)
      .map((o) => ({ o, shared: [...(termOf.get(o.id) ?? [])].filter((t) => mine.has(t)).length }))
      .filter((x) => x.shared > 0)
      .sort((a, b) => b.shared - a.shared || a.o.id - b.o.id)
      .slice(0, 3)
      .map((x) => ({ pageId: x.o.id, anchor: (x.o.keyword || x.o.title).slice(0, 80) }));
    if (JSON.stringify(next) !== JSON.stringify(page.internalLinks)) {
      await db.update(pages).set({ internalLinks: next }).where(eq(pages.id, page.id));
      changed++;
    }
  }
  return changed;
}
