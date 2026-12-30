import { and, desc, eq, gte, inArray, like } from "drizzle-orm";
import type { Db } from "@/db";
import { organizations, pages, posts, type Connector, type Page } from "@/db/schema";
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

/** Hours between two catch-up copies on one organization's blog network, so a new connection is not flooded. */
export const BACKLOG_GAP_HOURS = 20;

/**
 * Catches up articles published before a blog network (DEV, Hashnode, WordPress) was connected: they were never
 * copied, because a copy is made only when a page is published. Each run schedules at most one copy per
 * organization, newest article first, and none while another catch-up copy went out in the last BACKLOG_GAP_HOURS.
 * Returns how many copies were scheduled.
 */
export async function syndicateBacklog(db: Db, now = new Date()): Promise<number> {
  const orgs = await db.select({ id: organizations.id }).from(organizations).where(and(eq(organizations.paused, false), eq(organizations.emergencyStop, false)));
  let scheduled = 0;
  for (const org of orgs) {
    const [recent] = await db
      .select({ id: posts.id })
      .from(posts)
      .where(and(eq(posts.organizationId, org.id), eq(posts.channel, "blog"), like(posts.topic, "syndicate:page:%"), gte(posts.createdAt, new Date(now.getTime() - BACKLOG_GAP_HOURS * 3_600_000))))
      .limit(1);
    if (recent) continue;
    const published = await db
      .select({ id: pages.id, productId: pages.productId, kind: pages.kind, title: pages.title, body: pages.body, faq: pages.faq, publishedUrl: pages.publishedUrl })
      .from(pages)
      .where(and(eq(pages.organizationId, org.id), eq(pages.status, "published"), inArray(pages.kind, [...SYNDICATED_KINDS] as Page["kind"][])))
      .orderBy(desc(pages.publishedAt));
    if (!published.length) continue;
    const done = new Set(
      (
        await db
          .select({ topic: posts.topic })
          .from(posts)
          .where(and(eq(posts.organizationId, org.id), like(posts.topic, "syndicate:page:%")))
      ).map((r) => r.topic),
    );
    for (const page of published) {
      if (done.has(`syndicate:page:${page.id}`) || !page.publishedUrl) continue;
      const id = await syndicatePage(db, org.id, page, page.publishedUrl, now).catch(() => null);
      if (id) {
        scheduled++;
        break;
      }
    }
  }
  return scheduled;
}
