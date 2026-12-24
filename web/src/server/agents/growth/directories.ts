import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { listingTargets, type Product } from "@/db/schema";
import { researchFetchJson } from "@/server/research/http";
import type { IntelInput, IntelResult } from "@/server/intel/tasks";
import { errMessage } from "../util";
import { loadOrgProduct } from "../framework";
import { notFound, runGrowthTask, topWords } from "./shared";

type Kind = "directory" | "awesome_list" | "community" | "newsletter" | "marketplace";
type Cost = "free" | "paid" | "freemium" | "unknown";
export type CuratedTarget = { name: string; url: string; kind: Kind; cost: Cost; requirements: string };

/**
 * Real, well-known places where a person can list or announce a product. URLs were checked with a live
 * request (see the report): a few sit behind bot protection or a login, noted in `requirements`.
 * Submission is always done by a person; AURA only prepares the copy.
 */
export const CURATED_TARGETS: CuratedTarget[] = [
  {
    name: "AlternativeTo",
    url: "https://alternativeto.net/manage-item/",
    kind: "directory",
    cost: "free",
    requirements: "Requires a free account (the link opens a login). Add the product as an alternative to existing apps; the listing is reviewed by moderators.",
  },
  {
    name: "SaaSHub",
    url: "https://www.saashub.com/services/submit",
    kind: "directory",
    cost: "freemium",
    requirements: "Free submission; paid placement is optional. The product must be released and use its own domain (not a free subdomain).",
  },
  {
    name: "Product Hunt",
    url: "https://www.producthunt.com/",
    kind: "directory",
    cost: "free",
    requirements: "Needs an account (log in, then use Submit). Launch with a clear tagline, images and a maker comment. Never ask for upvotes; Product Hunt prohibits vote manipulation.",
  },
  {
    name: "Hacker News (Show HN)",
    url: "https://news.ycombinator.com/showhn.html",
    kind: "community",
    cost: "free",
    requirements: "Read the Show HN guidelines first: it must be something people can try, not a landing page or marketing. No asking for upvotes. Post only if it fits.",
  },
  {
    name: "BetaList",
    url: "https://betalist.com/submissions/new",
    kind: "directory",
    cost: "unknown",
    requirements: "For startups not yet widely launched. Submit through the form; the team reviews entries. Check the site for current options and any paid fast-track.",
  },
  {
    name: "Indie Hackers (Products)",
    url: "https://www.indiehackers.com/products",
    kind: "directory",
    cost: "free",
    requirements: "Requires a free account. Add the product to the directory and follow the community rules about self-promotion in posts.",
  },
  {
    name: "DEV Community",
    url: "https://dev.to/new",
    kind: "community",
    cost: "free",
    requirements: "Requires a free account. Write an original post that is useful on its own (a tutorial or story); disclose that you made the product. Pure ads are removed.",
  },
  {
    name: "Uneed",
    url: "https://www.uneed.best/submit-a-tool",
    kind: "directory",
    cost: "unknown",
    requirements: "Submit via the form. Check the site for current free and paid launch options before choosing one.",
  },
  {
    name: "Launching Next",
    url: "https://www.launchingnext.com/submit/",
    kind: "directory",
    cost: "freemium",
    requirements: "Submitting is free; the site says faster consideration is a paid option. Publication is at their discretion.",
  },
  {
    name: "Microlaunch",
    url: "https://microlaunch.net/",
    kind: "directory",
    cost: "unknown",
    requirements: "Launch platform for small products. Check the site for how to submit and for any paid options.",
  },
  {
    name: "Startup Stash",
    url: "https://startupstash.com/get-listed/",
    kind: "directory",
    cost: "paid",
    requirements: "Listing is paid (the site shows a fee). Not a zero-budget option; shown for completeness only.",
  },
];

/** Listing copy from the product's own facts only: no claims, numbers, reviews or comparisons. */
export function buildListingDraft(product: Pick<Product, "name" | "tagline" | "description" | "url">, kind: Kind = "directory", tagline = product.tagline): string {
  if (kind === "awesome_list") {
    const line = `- [${product.name}](${product.url || "URL"})${tagline ? ` - ${tagline.replace(/\.$/, "")}.` : ""}`;
    return line;
  }
  return [
    `Name: ${product.name}`,
    tagline && `Tagline: ${tagline}`,
    product.description && `Description: ${product.description}`,
    `Website: ${product.url || "(add your product URL in product settings)"}`,
  ]
    .filter(Boolean)
    .join("\n");
}

type GhSearch = { items?: { full_name: string; html_url: string; description: string | null; stargazers_count: number; archived?: boolean }[] };

export async function runDirectoryScout(db: Db, input: IntelInput): Promise<IntelResult> {
  return runGrowthTask(db, input, "distribution", "Find directories and lists to get listed on", async () => {
    const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
    if (!ctx) return notFound();
    const { product } = ctx;

    const candidates: CuratedTarget[] = CURATED_TARGETS.map((t) => ({ ...t }));
    const errors: string[] = [];

    // GitHub "awesome-<topic>" lists via the official search API (real repositories only).
    const words = topWords(`${product.tagline} ${product.description} ${product.audience} ${product.name}`, 4);
    const seen = new Set<string>();
    const stars = new Map<string, number>();
    for (const w of words) {
      if (input.signal?.aborted) break;
      try {
        const res = await researchFetchJson<GhSearch>(
          `https://api.github.com/search/repositories?q=${encodeURIComponent(`awesome-${w} in:name`)}&sort=stars&order=desc&per_page=5`,
          { headers: { Accept: "application/vnd.github+json" }, signal: input.signal },
        );
        for (const r of res.items ?? []) {
          const repo = r.full_name.split("/")[1] ?? "";
          if (r.archived || !/^awesome/i.test(repo) || r.stargazers_count < 100 || seen.has(r.html_url)) continue;
          seen.add(r.html_url);
          stars.set(r.html_url, r.stargazers_count);
          candidates.push({
            name: `${r.full_name} (awesome list)`,
            url: r.html_url,
            kind: "awesome_list",
            cost: "free",
            requirements: `GitHub list with ${r.stargazers_count} stars. Add via pull request following its CONTRIBUTING guidelines; many lists only accept established or open-source projects. Check it fits before submitting.`,
          });
        }
      } catch (e) {
        errors.push(`GitHub search for "${w}": ${errMessage(e).slice(0, 100)}`);
      }
      if (seen.size >= 8) break;
    }

    const existing = await db.select().from(listingTargets).where(eq(listingTargets.productId, product.id));
    const byUrl = new Map(existing.map((t) => [t.url, t]));
    let created = 0;
    for (const c of candidates) {
      const draft = buildListingDraft(product, c.kind);
      const prev = byUrl.get(c.url);
      if (!prev) {
        await db.insert(listingTargets).values({
          organizationId: input.organizationId,
          productId: product.id,
          name: c.name,
          url: c.url,
          kind: c.kind,
          cost: c.cost,
          requirements: c.requirements,
          draft,
          status: "ready",
          notes: stars.has(c.url) ? `${stars.get(c.url)} GitHub stars (public count)` : "",
        });
        created++;
      } else if (prev.status === "candidate" || prev.status === "ready") {
        await db
          .update(listingTargets)
          .set({ draft, requirements: c.requirements, cost: c.cost, status: "ready" })
          .where(and(eq(listingTargets.id, prev.id), eq(listingTargets.organizationId, input.organizationId)));
      }
    }
    return {
      summary: `${candidates.length} directories and lists checked; ${created} new, drafts prepared from product facts only. Nothing is submitted automatically.${errors.length ? ` Notes: ${errors.join("; ")}` : ""}`,
      created,
      usedAi: false,
      costMicros: 0,
    };
  });
}
