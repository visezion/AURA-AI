import { researchFetchJson } from "../http";
import type { EvidenceItem, ResearchSource } from "../types";
import { cleanText, envValue, num, toDate } from "./util";

type Node = { name?: string; tagline?: string; description?: string | null; url?: string; votesCount?: number; commentsCount?: number; createdAt?: string };

const GQL = `query Posts($first: Int!, $after: DateTime) {
  posts(first: $first, order: VOTES, postedAfter: $after) {
    edges { node { name tagline description url votesCount commentsCount createdAt } }
  }
}`;

/** Product Hunt official GraphQL API v2. The API has no free-text search, so recent top posts are filtered by the query words. */
export const producthunt: ResearchSource = {
  id: "producthunt",
  label: "Product Hunt",
  unavailableReason: () =>
    envValue("PRODUCT_HUNT_TOKEN")
      ? ""
      : "Needs PRODUCT_HUNT_TOKEN (a Product Hunt developer token). Note: Product Hunt's API terms restrict commercial use without their permission.",
  async search(query, opts = {}) {
    const token = envValue("PRODUCT_HUNT_TOKEN");
    if (!token) throw new Error("PRODUCT_HUNT_TOKEN is not set.");
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 30);
    const after = opts.since ?? new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const data = await researchFetchJson<{ data?: { posts?: { edges?: { node: Node }[] } }; errors?: { message: string }[] }>(
      "https://api.producthunt.com/v2/api/graphql",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: { query: GQL, variables: { first: 50, after: after.toISOString() } },
        signal: opts.signal,
      },
    );
    if (data.errors?.length) throw new Error(`Product Hunt: ${data.errors[0]!.message}`.slice(0, 200));
    const words = query.toLowerCase().split(/\W+/).filter((w) => w.length > 2);
    const items: EvidenceItem[] = [];
    for (const { node } of data.data?.posts?.edges ?? []) {
      if (!node.name || !node.url) continue;
      const hay = `${node.name} ${node.tagline ?? ""} ${node.description ?? ""}`.toLowerCase();
      if (words.length && !words.some((w) => hay.includes(w))) continue;
      items.push({
        source: "producthunt",
        url: node.url,
        title: cleanText(`${node.name}: ${node.tagline ?? ""}`, 300),
        excerpt: cleanText(node.description || node.tagline),
        publishedAt: toDate(node.createdAt),
        signals: { votes: num(node.votesCount), comments: num(node.commentsCount) },
      });
      if (items.length >= limit) break;
    }
    return items;
  },
};
