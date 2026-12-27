import { connectorFetch, failResponse, healthFromError, splitTitle } from "./http";
import { ConnectorError, type HealthResult, type PublishInput, type PublishResult, type PublishingConnector } from "./types";

const API = "https://dev.to/api";
const SERVICE = "DEV";
const HINT = "generate a new API key on dev.to and reconnect";

type Article = { id: number; url?: string; title?: string; public_reactions_count?: number; positive_reactions_count?: number; comments_count?: number; page_views_count?: number };

export function devtoTags(raw: string): string {
  return raw
    .split(/[,\s]+/)
    .map((t) => t.toLowerCase().replace(/[^a-z0-9]/g, ""))
    .filter(Boolean)
    .slice(0, 4)
    .join(",");
}

/** DEV Community (Forem API v1): publishes blog posts as articles. */
export function createDevtoConnector(opts: { apiKey: string; tags?: string; canonicalBase?: string }): PublishingConnector {
  const headers = { "api-key": opts.apiKey, Accept: "application/vnd.forem.api-v1+json" };
  const tags = devtoTags(opts.tags ?? "");

  async function myArticles(): Promise<Article[]> {
    const res = await connectorFetch(SERVICE, `${API}/articles/me/published?per_page=30`, { headers });
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    return (await res.json()) as Article[];
  }

  return {
    capabilities: { publish: true, metrics: true, email: false },

    async check(): Promise<HealthResult> {
      try {
        const res = await connectorFetch(SERVICE, `${API}/users/me`, { headers });
        if (!res.ok) await failResponse(SERVICE, res, HINT);
        const me = (await res.json()) as { username?: string };
        return { ok: true, status: "operational", accountLabel: `dev.to/${me.username ?? "unknown"}` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      const { title, body } = input.title ? { title: input.title, body: input.text } : splitTitle(input.text, "Update");
      const article: Record<string, unknown> = { title, body_markdown: body, published: true };
      if (tags) article.tags = tags;
      // The article's own original address wins; the configured site is only a fallback.
      if (input.canonicalUrl) article.canonical_url = input.canonicalUrl;
      else if (opts.canonicalBase) article.canonical_url = opts.canonicalBase;
      const res = await connectorFetch(SERVICE, `${API}/articles`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ article }),
        signal,
        sends: true,
      });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const a = (await res.json()) as Article;
      if (!a.id) throw new ConnectorError("DEV accepted the article but returned no id.", false, true);
      return { externalId: String(a.id), url: a.url ?? "" };
    },

    async getStatus(externalId: string) {
      const hit = (await myArticles()).find((a) => String(a.id) === externalId);
      if (!hit) {
        const res = await connectorFetch(SERVICE, `${API}/articles/${encodeURIComponent(externalId)}`, { headers });
        if (res.status === 404) return { exists: false };
        if (!res.ok) await failResponse(SERVICE, res, HINT);
        const a = (await res.json()) as Article;
        return { exists: true, url: a.url, metrics: { reactions: a.public_reactions_count ?? a.positive_reactions_count ?? 0, comments: a.comments_count ?? 0 } };
      }
      const metrics: Record<string, number> = { reactions: hit.public_reactions_count ?? hit.positive_reactions_count ?? 0, comments: hit.comments_count ?? 0 };
      if (typeof hit.page_views_count === "number") metrics.views = hit.page_views_count;
      return { exists: true, url: hit.url, metrics };
    },

    async findByIdempotency(text: string): Promise<PublishResult | null> {
      const { title } = splitTitle(text, "Update");
      const hit = (await myArticles()).find((a) => a.title === title);
      return hit ? { externalId: String(hit.id), url: hit.url ?? "" } : null;
    },
  };
}
