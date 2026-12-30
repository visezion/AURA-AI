import { connectorFetch, healthFromError, norm, splitTitle } from "./http";
import { ConnectorError, type HealthResult, type PublishInput, type PublishResult, type PublishingConnector } from "./types";

/**
 * Hashnode GraphQL API (official, gql.hashnode.com). Sources: apidocs.hashnode.com (publishPost mutation,
 * publication and post queries, personal access tokens). Publishes Markdown articles to the owner's publication,
 * with the original address as the canonical link when the article is republished.
 */
const API = "https://gql.hashnode.com";
const SERVICE = "Hashnode";
const HINT = "create a new personal access token at hashnode.com/settings/developer and reconnect Hashnode";

type Gql<T> = { data?: T; errors?: { message?: string; extensions?: { code?: string } }[] };

/** "opensource, Self Hosted" → [{ slug: "opensource", name: "opensource" }, { slug: "self-hosted", name: "Self Hosted" }] (at most 5). */
export function hashnodeTags(raw: string): { slug: string; name: string }[] {
  return raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 5)
    .map((name) => ({ name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") }))
    .filter((t) => t.slug);
}

export function createHashnodeConnector(opts: { token: string; host: string; tags?: string }): PublishingConnector {
  let publicationId = "";

  async function gql<T>(query: string, variables: Record<string, unknown>, sends = false, signal?: AbortSignal): Promise<T> {
    const res = await connectorFetch(SERVICE, API, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: opts.token },
      body: JSON.stringify({ query, variables }),
      sends,
      signal,
    });
    if (res.status === 401) throw new ConnectorError(`Hashnode rejected the token — ${HINT}.`, false, false, true);
    if (res.status === 429) throw new ConnectorError("Hashnode rate limit reached; will retry later.", true);
    if (res.status >= 500) throw new ConnectorError(`Hashnode is unavailable (HTTP ${res.status}).`, true);
    const j = (await res.json().catch(() => ({}))) as Gql<T>;
    if (j.errors?.length) {
      const e = j.errors[0]!;
      const unauth = e.extensions?.code === "UNAUTHENTICATED";
      throw new ConnectorError(unauth ? `Hashnode rejected the token — ${HINT}.` : `Hashnode refused: ${(e.message ?? "error").slice(0, 300)}.`, false, sends && !unauth && res.ok && !j.data);
    }
    if (!j.data) throw new ConnectorError(`Hashnode returned no data (HTTP ${res.status}).`, false);
    return j.data;
  }

  async function publication(): Promise<{ id: string; title: string; url: string }> {
    const d = await gql<{ publication: { id: string; title: string; url: string } | null }>("query P($host: String!) { publication(host: $host) { id title url } }", {
      host: opts.host.replace(/^https?:\/\//, "").replace(/\/.*$/, ""),
    });
    if (!d.publication) throw new ConnectorError(`No Hashnode publication at ${opts.host}.`, false);
    publicationId = d.publication.id;
    return d.publication;
  }

  return {
    capabilities: { publish: true, metrics: true, email: false },

    async check(): Promise<HealthResult> {
      try {
        const me = await gql<{ me: { username: string } }>("query { me { username } }", {});
        const p = await publication();
        return { ok: true, status: "operational", accountLabel: `${p.title} (@${me.me.username})` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      if (!publicationId) await publication();
      const { title, body } = splitTitle(input.text, input.title ?? "Article");
      const md = body.length >= 1 ? body : input.text;
      const variables = {
        input: {
          title: input.title ?? title,
          contentMarkdown: md,
          publicationId,
          tags: hashnodeTags(opts.tags ?? ""),
          ...(input.canonicalUrl ? { originalArticleURL: input.canonicalUrl } : {}),
        },
      };
      const d = await gql<{ publishPost: { post: { id: string; url: string } | null } }>(
        "mutation Publish($input: PublishPostInput!) { publishPost(input: $input) { post { id url } } }",
        variables,
        true,
        signal,
      );
      const post = d.publishPost.post;
      if (!post?.id) throw new ConnectorError("Hashnode accepted the article but returned no id.", false, true);
      return { externalId: post.id, url: post.url };
    },

    async getStatus(externalId: string) {
      const d = await gql<{ post: { url: string; views?: number; reactionCount?: number; responseCount?: number } | null }>(
        "query Post($id: ID!) { post(id: $id) { url views reactionCount responseCount } }",
        { id: externalId },
      );
      if (!d.post) return { exists: false };
      return { exists: true, url: d.post.url, metrics: { views: d.post.views ?? 0, reactions: d.post.reactionCount ?? 0, comments: d.post.responseCount ?? 0 } };
    },

    async findByIdempotency(text: string): Promise<PublishResult | null> {
      const host = opts.host.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      const d = await gql<{ publication: { posts: { edges: { node: { id: string; title: string; url: string } }[] } } | null }>(
        "query Recent($host: String!) { publication(host: $host) { posts(first: 10) { edges { node { id title url } } } } }",
        { host },
      ).catch(() => null);
      const want = norm(splitTitle(text, "Article").title);
      const hit = d?.publication?.posts.edges.map((e) => e.node).find((n) => norm(n.title) === want);
      return hit ? { externalId: hit.id, url: hit.url } : null;
    },
  };
}
