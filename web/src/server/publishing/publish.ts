import { and, eq, inArray } from "drizzle-orm";
import { syndicatePage } from "./syndicate";
import type { Db } from "@/db";
import { connectors, organizations, pages, products, type Connector, type Page, type PublishTarget } from "@/db/schema";
import { addDays, publicBase } from "../agents/util";
import { authorize } from "../autonomy/authorize";
import { recordDecision } from "../autonomy/decisions";
import { audit } from "../audit";
import { connectorFetch, failResponse, safeBaseUrl } from "../connectors/http";
import { loadConnector, readSecrets } from "../connectors/registry";
import { ConnectorError } from "../connectors/types";
import { findKnowledge } from "../agents/framework";
import { buildJsonLd } from "./jsonld";
import { refreshInternalLinks } from "./links";
import { pageMarkdown, safeHtml } from "./text";
import { FRESH_DAYS } from "./verify";

export type PublishOutcome =
  | { ok: true; url: string; target: PublishTarget; connectorId: number | null }
  | { ok: false; reason: string; needsApproval?: boolean };

/** Who is publishing: "autopilot" (policy decides) or "user:<id>" (a person approved it in the studio). */
export type PublishActor = "autopilot" | `user:${string}` | (string & {});

export const CONNECTOR_KIND_FOR: Partial<Record<PublishTarget, Connector["kind"]>> = { wordpress: "wordpress", github: "github", webhook: "webhook" };

/** The public address of a page hosted by AURA. */
export function auraPageUrl(productSlug: string, pageSlug: string): string {
  return `${publicBase()}/p/${productSlug}/${pageSlug}`;
}

/** YAML front matter + Markdown, the format written to repositories. */
export function pageFileContent(page: Page, productName: string): string {
  const q = (s: string) => JSON.stringify(s);
  const front = [
    "---",
    `title: ${q(page.title)}`,
    `description: ${q(page.metaDescription)}`,
    `slug: ${q(page.slug)}`,
    `kind: ${q(page.kind)}`,
    page.keyword && `keyword: ${q(page.keyword)}`,
    page.segment && `segment: ${q(page.segment)}`,
    `date: ${q(new Date().toISOString().slice(0, 10))}`,
    `generator: ${q("AURA")}`,
    `product: ${q(productName)}`,
    "---",
  ].filter(Boolean);
  return `${front.join("\n")}\n\n${pageMarkdown(page)}\n`;
}

/** Signed webhook payload for a page. */
export function pagePayload(page: Page, productName: string, url: string) {
  return {
    event: "page.published",
    product: productName,
    page: {
      id: page.id,
      kind: page.kind,
      slug: page.slug,
      title: page.title,
      metaDescription: page.metaDescription,
      keyword: page.keyword,
      segment: page.segment,
      markdown: pageMarkdown(page),
      html: safeHtml(pageMarkdown(page)),
      faq: page.faq,
      blocks: page.blocks,
      jsonLd: buildJsonLd(page, { name: productName, tagline: "", description: "", url: "" }, url),
      url,
    },
  };
}

async function pickConnector(db: Db, organizationId: number, target: PublishTarget, connectorId: number | null): Promise<Connector | null> {
  const kind = CONNECTOR_KIND_FOR[target];
  if (!kind) return null;
  const rows = await db
    .select()
    .from(connectors)
    .where(and(eq(connectors.organizationId, organizationId), eq(connectors.kind, kind), eq(connectors.status, "operational")))
    .orderBy(connectors.id);
  return (connectorId ? rows.find((r) => r.id === connectorId) : rows[0]) ?? null;
}

async function publishWordPress(row: Connector, page: Page): Promise<{ externalId: string; url: string }> {
  const cfg = row.config;
  const secrets = readSecrets(row);
  if (!cfg.siteUrl || !cfg.username || !secrets.appPassword) throw new ConnectorError("The WordPress connection is not fully configured.", false);
  const base = safeBaseUrl(String(cfg.siteUrl), "WordPress");
  const auth = `Basic ${Buffer.from(`${cfg.username}:${secrets.appPassword.replace(/\s+/g, "")}`).toString("base64")}`;
  const collection = page.kind === "landing" ? "pages" : "posts";
  const api = (id?: string) => new URL(`/wp-json/wp/v2/${collection}${id ? `/${encodeURIComponent(id)}` : ""}`, base).toString();
  const body = JSON.stringify({ title: page.title, content: safeHtml(pageMarkdown(page)), excerpt: page.metaDescription, slug: page.slug, status: "publish" });
  const send = (url: string) => connectorFetch("WordPress", url, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" }, body, sends: true });
  let res = page.externalId ? await send(api(page.externalId)) : await send(api());
  if (page.externalId && res.status === 404) res = await send(api()); // it was deleted on the site: create it again
  if (!res.ok) await failResponse("WordPress", res, "create a new application password and reconnect");
  const p = (await res.json()) as { id?: number; link?: string };
  if (!p.id) throw new ConnectorError("WordPress accepted the page but returned no id.", false, true);
  return { externalId: String(p.id), url: p.link ?? "" };
}

async function softwareFacts(db: Db, organizationId: number, productId: number) {
  const rows = await findKnowledge(db, { organizationId, productId, statuses: ["verified"], limit: 100 });
  const pick = (re: RegExp) => rows.find((k) => re.test(k.title))?.content.trim().slice(0, 100) || undefined;
  return { applicationCategory: pick(/^(application )?category$/i), operatingSystem: pick(/^(operating systems?|platforms?)$/i) };
}

/**
 * Publishes a verified page to its target. Requires a passed verification and either policy "allow" (autopilot) or a person's
 * approval (status "approved", or any call by a person). Records a decision and an audit event either way.
 */
export async function publishPage(db: Db, organizationId: number, pageId: number, actor: PublishActor): Promise<PublishOutcome> {
  const [page] = await db.select().from(pages).where(and(eq(pages.id, pageId), eq(pages.organizationId, organizationId)));
  if (!page) return { ok: false, reason: "Page not found." };
  const [org] = await db.select().from(organizations).where(eq(organizations.id, organizationId));
  const person = actor.startsWith("user:");
  const refuse = async (reason: string, needsApproval = false, policyDecision = "n/a"): Promise<PublishOutcome> => {
    await recordDecision(db, {
      organizationId,
      productId: page.productId,
      actor: person ? actor : "autopilot",
      category: "website_publishing",
      action: "page.publish",
      subjectType: "page",
      subjectId: page.id,
      rationale: `Did not publish "${page.title}": ${reason}`,
      policyDecision,
      outcome: `blocked: ${reason}`,
    });
    return { ok: false, reason, needsApproval };
  };
  if (!org) return { ok: false, reason: "Organization not found." };
  if (page.status === "archived" || page.status === "rejected") return refuse(`The page is ${page.status}.`);
  if (!page.verification?.passed) return refuse("The page has not passed verification.");
  if (page.status === "draft") return refuse("The page is still a draft; it must pass verification and reach review first.");

  const auth = await authorize(db, org, "website_publishing");
  if (auth.decision === "deny") return refuse(`Policy denies website publishing (${auth.reasons.join(" ")})`, false, "deny");
  if (!person && auth.decision !== "allow" && page.status !== "approved") {
    return refuse("A person must approve this page before it is published.", true, auth.decision);
  }

  let url = "";
  let externalId = page.externalId;
  let connectorId: number | null = null;
  let usedRow: Connector | null = null;
  const [product] = await db.select().from(products).where(and(eq(products.id, page.productId), eq(products.organizationId, organizationId)));
  if (!product) return refuse("Product not found.");
  try {
    if (page.target === "aura") {
      url = auraPageUrl(product.slug, page.slug);
    } else if (page.target === "static") {
      externalId = `static:${page.slug}`; // exported on demand from /publishing/export
    } else {
      const row = await pickConnector(db, organizationId, page.target, page.connectorId);
      if (!row) return refuse(`No operational ${page.target} connection. Connect and test it in Settings › Connections.`);
      connectorId = row.id;
      usedRow = row;
      if (page.target === "wordpress") {
        ({ externalId, url } = await publishWordPress(row, page));
      } else if (page.target === "github") {
        const loaded = await loadConnector(db, organizationId, row.id);
        if (!loaded?.github) return refuse("The GitHub connection is not fully configured.");
        const file = await loaded.github.putFile(page.slug, pageFileContent(page, product.name), `AURA: publish ${page.slug}`);
        externalId = file.path;
        url = file.url;
      } else if (page.target === "webhook") {
        const loaded = await loadConnector(db, organizationId, row.id);
        if (!loaded?.webhook) return refuse("The webhook connection is not fully configured.");
        const sent = await loaded.webhook.send(pagePayload(page, product.name, page.publishedUrl));
        const remoteUrl = typeof sent.json.url === "string" && /^https?:\/\//.test(sent.json.url) ? sent.json.url : "";
        externalId = typeof sent.json.id === "string" || typeof sent.json.id === "number" ? String(sent.json.id) : String(page.id);
        url = remoteUrl || page.publishedUrl;
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Publishing failed";
    await recordDecision(db, { organizationId, productId: page.productId, actor: person ? actor : "autopilot", category: "website_publishing", action: "page.publish", subjectType: "page", subjectId: page.id, rationale: `Publishing "${page.title}" to ${page.target} failed.`, policyDecision: auth.decision, outcome: `failed: ${msg}` });
    return { ok: false, reason: msg };
  }

  const now = new Date();
  const jsonLd = buildJsonLd({ ...page, publishedAt: page.publishedAt ?? now, updatedAt: now }, product, url, await softwareFacts(db, organizationId, product.id));
  await db
    .update(pages)
    .set({ status: "published", publishedAt: page.publishedAt ?? now, publishedUrl: url, externalId, connectorId, jsonLd, freshUntil: addDays(now, FRESH_DAYS), lastCheckedAt: now, updatedAt: now })
    .where(and(eq(pages.id, page.id), eq(pages.organizationId, organizationId)));
  await refreshInternalLinks(db, organizationId, page.productId);
  // Republish the article on the product's blog network (DEV, Hashnode, WordPress) so searchers find it there too.
  await syndicatePage(db, organizationId, page, url, now, usedRow).catch(() => null);
  await recordDecision(db, {
    organizationId,
    productId: page.productId,
    actor: person ? actor : "autopilot",
    category: "website_publishing",
    action: "page.publish",
    subjectType: "page",
    subjectId: page.id,
    rationale: `Published "${page.title}" to ${page.target}${person ? " after a person approved it" : " under the organization's website publishing policy"}.`,
    inputs: { kind: page.kind, target: page.target, verification: "passed", originalityOverlapPct: page.verification.originality.maxOverlapPct },
    policyDecision: auth.decision,
    outcome: "done",
  });
  await audit(db, organizationId, person ? { type: "user", id: actor.slice(5) } : { type: "agent", id: "seo" }, "page.published", `page:${page.id}`, { target: page.target, slug: page.slug });
  return { ok: true, url, target: page.target, connectorId };
}

/** Pages a person may still act on in the studio. */
export const OPEN_STATUSES = ["draft", "review", "approved"] as const;
export async function connectorsForTargets(db: Db, organizationId: number) {
  return db
    .select({ id: connectors.id, kind: connectors.kind, name: connectors.name, accountLabel: connectors.accountLabel })
    .from(connectors)
    .where(and(eq(connectors.organizationId, organizationId), inArray(connectors.kind, ["wordpress", "github", "webhook"]), eq(connectors.status, "operational")))
    .orderBy(connectors.id);
}
