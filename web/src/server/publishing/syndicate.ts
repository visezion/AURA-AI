import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { posts, type Connector, type Page } from "@/db/schema";
import { channelConnector } from "../connectors/registry";
import { localOnlyLinks } from "../policy";

/** Page kinds worth republishing on the connected blog networks (DEV, Hashnode, WordPress). */
export const SYNDICATED_KINDS: readonly string[] = ["article", "tutorial", "faq", "comparison", "alternative"];

/** Minutes between publishing a page and its blog copy, so the original is indexed first. */
export const SYNDICATE_DELAY_MIN = 30;

const CANONICAL = /\[\[\s*canonical\s*:\s*(https:\/\/[^\]\s]+)\s*\]\]/i;

/** Splits the original-article marker off a blog post body: [[canonical:https://…]]. */
export function parseCanonical(body: string): { text: string; canonicalUrl?: string } {
  const m = body.match(CANONICAL);
  if (!m) return { text: body };
  return { text: body.replace(new RegExp(CANONICAL.source, "gi"), "").replace(/\n{3,}/g, "\n\n").trim(), canonicalUrl: m[1] };
}

/** Markdown for the blog copy: the article, its FAQ, and a link back to the original when that is public. */
export function syndicationBody(page: Pick<Page, "title" | "body" | "faq">, originalUrl: string): string {
  const parts = [`# ${page.title}`, "", page.body.trim()];
  if (page.faq?.length) {
    parts.push("", "## Frequently asked questions");
    for (const f of page.faq) parts.push("", `### ${f.q}`, "", f.a);
  }
  const publicOriginal = /^https:\/\//.test(originalUrl) && localOnlyLinks(originalUrl).length === 0;
  if (publicOriginal) parts.push("", "---", "", `*Originally published at ${originalUrl}*`, "", `[[canonical:${originalUrl}]]`);
  return parts.join("\n").trim();
}

/**
 * After a verified article is published, schedules a copy on the product's blog network (DEV, Hashnode or
 * WordPress), so people who search find the answer there too. The copy names the original as canonical, goes
 * through the social publishing policy like every post, and is made once per page. Returns the post id, or null
 * when the page kind is not syndicated, no blog is connected for the product, or a copy already exists.
 */
export async function syndicatePage(
  db: Db,
  organizationId: number,
  page: Pick<Page, "id" | "productId" | "kind" | "title" | "body" | "faq">,
  originalUrl: string,
  now = new Date(),
  publishedVia: Pick<Connector, "id" | "kind" | "config"> | null = null,
): Promise<number | null> {
  if (!SYNDICATED_KINDS.includes(page.kind)) return null;
  const blog = await channelConnector(db, organizationId, "blog", page.productId);
  if (!blog) return null;
  // The article already lives on that blog (published to the same WordPress site): a copy would be a duplicate.
  if (publishedVia && sameSite(blog, publishedVia)) return null;
  const topic = `syndicate:page:${page.id}`;
  const [done] = await db
    .select({ id: posts.id })
    .from(posts)
    .where(and(eq(posts.organizationId, organizationId), eq(posts.topic, topic)))
    .limit(1);
  if (done) return null;
  const [row] = await db
    .insert(posts)
    .values({
      organizationId,
      productId: page.productId,
      channel: "blog",
      body: syndicationBody(page, originalUrl),
      source: "ai",
      angle: page.kind,
      topic,
      status: "scheduled",
      scheduledAt: new Date(now.getTime() + SYNDICATE_DELAY_MIN * 60_000),
    })
    .returning({ id: posts.id });
  return row?.id ?? null;
}

const siteOf = (c: Pick<Connector, "kind" | "config">) => `${c.kind}:${String((c.config as Record<string, unknown> | null)?.siteUrl ?? "").trim().toLowerCase().replace(/\/+$/, "")}`;
function sameSite(a: Pick<Connector, "id" | "kind" | "config">, b: Pick<Connector, "id" | "kind" | "config">): boolean {
  return a.id === b.id || (a.kind === "wordpress" && b.kind === "wordpress" && siteOf(a) === siteOf(b) && siteOf(a) !== "wordpress:");
}
