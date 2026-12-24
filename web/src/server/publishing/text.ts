import type { Page } from "@/db/schema";
import { markdownToHtml } from "../connectors/wordpress";

type PageLike = Pick<Page, "kind" | "title" | "metaDescription" | "body" | "blocks" | "faq">;

export function slugify(s: string, max = 70): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

export const wordCount = (s: string): number => s.trim().split(/\s+/).filter(Boolean).length;

/** Every string inside a block (not its "type"), in reading order. */
function blockStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) blockStrings(x, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (k !== "type") blockStrings(x, out);
  return out;
}

/** All reader-visible text of a page: title, description, body, landing blocks and FAQ. */
export function pageText(p: PageLike): string {
  return [p.title, p.metaDescription, p.body, ...blockStrings(p.blocks), ...p.faq.flatMap((f) => [f.q, f.a])].filter(Boolean).join("\n");
}

type Block = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const items = (v: unknown): { title: string; description: string }[] =>
  Array.isArray(v) ? v.map((i) => (typeof i === "string" ? { title: "", description: i } : { title: str((i as Block).title), description: str((i as Block).description) })) : [];

/** Landing-page blocks as Markdown (used for preview, static export and repositories). */
export function blocksToMarkdown(blocks: Block[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case "hero":
        out.push(`# ${str(b.headline)}`, str(b.subheadline), str(b.cta) && `**${str(b.cta)}**`);
        break;
      case "problem":
        out.push("## The problem", ...((b.points as unknown[]) ?? []).map((p) => `- ${str(p)}`).join("\n").split("\n\n"));
        break;
      case "features":
        out.push("## What it does", items(b.items).map((i) => `- **${i.title}** ${i.description}`.trim()).join("\n"));
        break;
      case "steps":
        out.push("## How it works", items(b.items).map((i, n) => `${n + 1}. ${i.title} ${i.description}`.trim()).join("\n"));
        break;
      case "faq":
        out.push("## Questions", items(b.items).map((i) => `### ${i.title}\n\n${i.description}`).join("\n\n"));
        break;
      case "cta":
        out.push(`## ${str(b.headline)}`, str(b.label) && `**${str(b.label)}**`);
        break;
    }
  }
  return out.filter(Boolean).join("\n\n");
}

/** Markdown of the whole page body, including the FAQ section. */
export function pageMarkdown(p: PageLike): string {
  const base = p.kind === "landing" ? blocksToMarkdown(p.blocks) : p.body;
  const faqInBlocks = p.blocks.some((b) => b.type === "faq");
  const faq = p.faq.length && !faqInBlocks ? `\n\n## Frequently asked questions\n\n${p.faq.map((f) => `### ${f.q}\n\n${f.a}`).join("\n\n")}` : "";
  return `${base}${faq}`.trim();
}

/** Markdown → HTML that cannot break out of attributes (quotes in URLs are encoded first). */
export function safeHtml(md: string): string {
  const cleaned = md.replace(/<[^>\n]*>/g, " ").replace(/\]\((https?:\/\/[^\s)]+)\)/g, (_m, u: string) => `](${u.replace(/["'<>`]/g, (c) => encodeURIComponent(c))})`);
  return markdownToHtml(cleaned);
}

/** Lower-case words (letters/digits) used for shingles. */
export function words(text: string): string[] {
  return text.toLowerCase().replace(/https?:\/\/\S+/g, " ").match(/[\p{L}\p{N}']+/gu) ?? [];
}

export function shingles(text: string, size = 8): Set<string> {
  const w = words(text);
  const out = new Set<string>();
  for (let i = 0; i + size <= w.length; i++) out.add(w.slice(i, i + size).join(" "));
  return out;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** A self-contained HTML document for one page (static export). */
export function pageHtmlDocument(p: PageLike & { jsonLd?: Record<string, unknown>[] }, canonical?: string): string {
  const ld = (p.jsonLd ?? []).map((j) => `<script type="application/ld+json">${JSON.stringify(j).replace(/</g, "\\u003c")}</script>`).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(p.title)}</title>
<meta name="description" content="${escapeHtml(p.metaDescription)}">
${canonical ? `<link rel="canonical" href="${escapeHtml(canonical)}">\n` : ""}${ld}
<style>body{font:17px/1.65 system-ui,sans-serif;max-width:46rem;margin:2.5rem auto;padding:0 1rem;color:#1c1917}h1,h2,h3{line-height:1.25}a{color:#0f766e}</style>
</head><body><main>
<h1>${escapeHtml(p.title)}</h1>
${safeHtml(pageMarkdown(p).replace(/^# .*\n+/, ""))}
</main></body></html>
`;
}
