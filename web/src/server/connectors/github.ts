import { connectorFetch, failResponse, healthFromError } from "./http";
import { ConnectorError, type HealthResult } from "./types";

const SERVICE = "GitHub";
const HINT = "create a new fine-grained token with Contents read and write on the repository and reconnect";
const API = "https://api.github.com";

export type GithubOptions = { token: string; repo: string; branch?: string; pathPrefix?: string };
export type GithubFileResult = { path: string; sha: string; url: string; created: boolean };

/** "owner/name" only: letters, digits, dot, dash, underscore. */
export function parseRepo(repo: string): { owner: string; name: string } {
  const m = repo.trim().match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!m) throw new ConnectorError("GitHub repository must look like owner/name.", false);
  return { owner: m[1]!, name: m[2]! };
}

/** Folder inside the repository ("docs/", "content/blog/") — never absolute and never leaving the repository. */
export function cleanPathPrefix(prefix: string | undefined): string {
  const p = (prefix ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (p.split("/").some((seg) => seg === "..")) throw new ConnectorError("The GitHub folder must not contain '..'.", false);
  if (!/^[A-Za-z0-9_./ -]*$/.test(p)) throw new ConnectorError("The GitHub folder contains unsupported characters.", false);
  return p && !p.endsWith("/") ? `${p}/` : p;
}

/** Writes Markdown files into one repository through the GitHub contents API (token: fine-grained, Contents read/write on that repo only). */
export function createGithubConnector(opts: GithubOptions) {
  const { owner, name } = parseRepo(opts.repo);
  const branch = (opts.branch ?? "").trim() || "main";
  const prefix = cleanPathPrefix(opts.pathPrefix);
  const headers = {
    Authorization: `Bearer ${opts.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "AURA-publisher",
  };
  const repoUrl = `${API}/repos/${owner}/${name}`;
  const fileUrl = (path: string) => `${repoUrl}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;

  return {
    prefix,
    branch,

    async check(): Promise<HealthResult> {
      try {
        const res = await connectorFetch(SERVICE, `${repoUrl}`, { headers });
        if (!res.ok) await failResponse(SERVICE, res, HINT);
        const r = (await res.json()) as { full_name?: string; permissions?: { push?: boolean } };
        if (r.permissions && r.permissions.push === false) return { ok: false, status: "restricted", error: "This token cannot write to the repository (needs Contents: read and write)." };
        return { ok: true, status: "operational", accountLabel: `${r.full_name ?? opts.repo}@${branch}` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    /** Creates the file, or updates it when it already exists (the existing sha is required by GitHub). */
    async putFile(slug: string, content: string, message: string, signal?: AbortSignal): Promise<GithubFileResult> {
      if (!/^[a-z0-9][a-z0-9-]{0,100}$/.test(slug)) throw new ConnectorError("Invalid page slug for a file name.", false);
      const path = `${prefix}${slug}.md`;
      let sha: string | undefined;
      const existing = await connectorFetch(SERVICE, `${fileUrl(path)}?ref=${encodeURIComponent(branch)}`, { headers, signal });
      if (existing.ok) sha = ((await existing.json()) as { sha?: string }).sha;
      else if (existing.status !== 404) await failResponse(SERVICE, existing, HINT);
      else await existing.body?.cancel();
      const res = await connectorFetch(SERVICE, fileUrl(path), {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ message, content: Buffer.from(content, "utf8").toString("base64"), branch, ...(sha ? { sha } : {}) }),
        signal,
        sends: true,
      });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const j = (await res.json()) as { content?: { sha?: string; html_url?: string; path?: string } };
      return { path: j.content?.path ?? path, sha: j.content?.sha ?? "", url: j.content?.html_url ?? `https://github.com/${owner}/${name}/blob/${branch}/${path}`, created: !sha };
    },
  };
}
export type GithubConnector = ReturnType<typeof createGithubConnector>;
