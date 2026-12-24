import { researchFetchJson } from "../http";
import type { EvidenceItem, ResearchSource } from "../types";
import { cleanText, envValue, num, stripHtml, toDate } from "./util";

type Repo = {
  html_url?: string;
  full_name?: string;
  description?: string | null;
  stargazers_count?: number;
  forks_count?: number;
  open_issues_count?: number;
  pushed_at?: string | null;
  created_at?: string | null;
};
type Issue = {
  html_url?: string;
  title?: string;
  body?: string | null;
  comments?: number;
  reactions?: { total_count?: number };
  created_at?: string | null;
  repository_url?: string;
};

function headers(): Record<string, string> {
  const h: Record<string, string> = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  const token = envValue("GITHUB_TOKEN");
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

/** GitHub repository and issue search through the official REST API. Frugal: two requests per query. */
export const github: ResearchSource = {
  id: "github",
  label: "GitHub",
  unavailableReason: () => "",
  async search(query, opts = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 10, 2), 30);
    const half = Math.ceil(limit / 2);
    const since = opts.since ? ` created:>=${opts.since.toISOString().slice(0, 10)}` : "";
    const items: EvidenceItem[] = [];
    const repos = await researchFetchJson<{ items?: Repo[] }>(
      `https://api.github.com/search/repositories?${new URLSearchParams({ q: query, sort: "stars", order: "desc", per_page: String(half) })}`,
      { headers: headers(), signal: opts.signal },
    );
    for (const r of repos.items ?? []) {
      if (!r.html_url || !r.full_name) continue;
      items.push({
        source: "github",
        url: r.html_url,
        title: cleanText(r.full_name, 300),
        excerpt: cleanText(r.description),
        publishedAt: toDate(r.pushed_at ?? r.created_at),
        signals: { stars: num(r.stargazers_count), forks: num(r.forks_count), open_issues: num(r.open_issues_count) },
      });
    }
    const issues = await researchFetchJson<{ items?: Issue[] }>(
      `https://api.github.com/search/issues?${new URLSearchParams({ q: `${query} is:issue is:public${since}`, sort: "reactions", order: "desc", per_page: String(half) })}`,
      { headers: headers(), signal: opts.signal },
    );
    for (const i of issues.items ?? []) {
      if (!i.html_url || !i.title) continue;
      items.push({
        source: "github",
        url: i.html_url,
        title: cleanText(i.title, 300),
        excerpt: stripHtml(i.body),
        publishedAt: toDate(i.created_at),
        signals: { comments: num(i.comments), reactions: num(i.reactions?.total_count) },
      });
    }
    return items;
  },
};
