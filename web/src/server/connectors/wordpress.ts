import { connectorFetch, failResponse, healthFromError, safeBaseUrl, splitTitle } from "./http";
import { ConnectorError, type HealthResult, type PublishInput, type PublishResult, type PublishingConnector } from "./types";

const SERVICE = "WordPress";
const HINT = "create a new application password and reconnect";

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Small, safe Markdown → HTML for AURA's own blog drafts (headings, lists, links, paragraphs). */
export function markdownToHtml(md: string): string {
  const inline = (s: string) =>
    escapeHtml(s)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?])/g, '$1<a href="$2">$2</a>');
  const out: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) out.push(`<ul>${list.map((li) => `<li>${inline(li)}</li>`).join("")}</ul>`);
    list = [];
  };
  for (const block of md.replace(/\r\n/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n");
    if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
      list.push(...lines.map((l) => l.replace(/^\s*[-*]\s+/, "")));
      continue;
    }
    flush();
    const h = block.match(/^(#{1,6})\s+(.+)$/);
    if (h && lines.length === 1) out.push(`<h${Math.min(6, h[1]!.length + 1)}>${inline(h[2]!)}</h${Math.min(6, h[1]!.length + 1)}>`);
    else out.push(`<p>${lines.map(inline).join("<br>")}</p>`);
  }
  flush();
  return out.join("\n");
}

/** Self-hosted WordPress (REST API + Application Passwords). */
export function createWordPressConnector(opts: { siteUrl: string; username: string; appPassword: string }): PublishingConnector {
  const base = safeBaseUrl(opts.siteUrl, SERVICE);
  const auth = `Basic ${Buffer.from(`${opts.username}:${opts.appPassword.replace(/\s+/g, "")}`).toString("base64")}`;
  const api = (path: string) => new URL(`/wp-json/wp/v2${path}`, base).toString();

  return {
    capabilities: { publish: true, metrics: false, email: false },

    async check(): Promise<HealthResult> {
      try {
        const res = await connectorFetch(SERVICE, api("/users/me?context=edit"), { headers: { Authorization: auth } });
        if (!res.ok) await failResponse(SERVICE, res, HINT);
        const me = (await res.json()) as { username?: string; name?: string; capabilities?: Record<string, boolean> };
        if (me.capabilities && me.capabilities.publish_posts === false) {
          return { ok: false, status: "restricted", error: "This WordPress user cannot publish posts." };
        }
        return { ok: true, status: "operational", accountLabel: `${me.username ?? me.name ?? opts.username}@${base.host}` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      const { title, body } = input.title ? { title: input.title, body: input.text } : splitTitle(input.text, "Update");
      const res = await connectorFetch(SERVICE, api("/posts"), {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify({ title, content: markdownToHtml(body), status: "publish" }),
        signal,
        sends: true,
      });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const p = (await res.json()) as { id?: number; link?: string };
      if (!p.id) throw new ConnectorError("WordPress accepted the post but returned no id.", false, true);
      return { externalId: String(p.id), url: p.link ?? "" };
    },

    async getStatus(externalId: string) {
      const res = await connectorFetch(SERVICE, api(`/posts/${encodeURIComponent(externalId)}?context=edit`), { headers: { Authorization: auth } });
      if (res.status === 404) return { exists: false };
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const p = (await res.json()) as { link?: string; status?: string };
      return { exists: p.status !== "trash", url: p.link };
    },

    async findByIdempotency(text: string): Promise<PublishResult | null> {
      const { title } = splitTitle(text, "Update");
      const res = await connectorFetch(SERVICE, api(`/posts?context=edit&per_page=20&author=me&search=${encodeURIComponent(title.slice(0, 60))}`), { headers: { Authorization: auth } });
      if (!res.ok) return null;
      const list = (await res.json()) as { id: number; link?: string; title?: { raw?: string; rendered?: string } }[];
      const hit = list.find((p) => (p.title?.raw ?? p.title?.rendered) === title);
      return hit ? { externalId: String(hit.id), url: hit.link ?? "" } : null;
    },
  };
}
