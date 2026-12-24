/** Normalises the loosely-typed landing page `blocks` JSON into plain text sections. Rendering escapes everything. */

export type SiteItem = { title: string; text: string };
export type SiteBlock = {
  type: string;
  heading: string;
  text: string;
  items: SiteItem[];
  faq: { q: string; a: string }[];
  table: { head: string[]; rows: string[][] } | null;
  cta: { label: string; href: string } | null;
};

const str = (v: unknown, max = 2000): string => (typeof v === "string" ? v.trim().slice(0, max) : typeof v === "number" ? String(v) : "");
const first = (o: Record<string, unknown>, keys: string[], max?: number) => {
  for (const k of keys) {
    const s = str(o[k], max);
    if (s) return s;
  }
  return "";
};

function toItems(raw: unknown): SiteItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 24).flatMap((x): SiteItem[] => {
    if (typeof x === "string") return x.trim() ? [{ title: "", text: x.trim().slice(0, 600) }] : [];
    if (x && typeof x === "object") {
      const o = x as Record<string, unknown>;
      const title = first(o, ["title", "name", "label", "heading", "step"], 160);
      const text = first(o, ["text", "body", "description", "detail", "content"], 600);
      return title || text ? [{ title, text }] : [];
    }
    return [];
  });
}

export function normalizeBlocks(blocks: unknown): SiteBlock[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.slice(0, 30).flatMap((b): SiteBlock[] => {
    if (!b || typeof b !== "object") return [];
    const o = b as Record<string, unknown>;
    const isFaqBlock = str(o.type, 30).toLowerCase() === "faq";
    // The publishing engine stores FAQ blocks as items [{title, description}]; treat those as questions and answers.
    const faqRaw = Array.isArray(o.faq) ? o.faq : Array.isArray(o.questions) ? o.questions : isFaqBlock && Array.isArray(o.items) ? o.items : [];
    const faq = faqRaw.slice(0, 30).flatMap((f) => {
      const r = (f ?? {}) as Record<string, unknown>;
      const q = first(r, ["q", "question", "title"], 300);
      const a = first(r, ["a", "answer", "description", "text"], 2000);
      return q && a ? [{ q, a }] : [];
    });
    let table: SiteBlock["table"] = null;
    const rows = Array.isArray(o.rows) ? o.rows : null;
    if (rows?.length) {
      const asRows = rows.slice(0, 40).map((r) => (Array.isArray(r) ? r.map((c) => str(c, 300)) : Object.values((r ?? {}) as Record<string, unknown>).map((c) => str(c, 300))));
      const head = Array.isArray(o.columns) ? o.columns.map((c) => str(c, 100)) : Array.isArray(o.headers) ? o.headers.map((c) => str(c, 100)) : [];
      table = { head, rows: asRows };
    }
    const ctaLabel = first(o, ["ctaLabel", "cta", "buttonText", "button", "label"], 80);
    const items = isFaqBlock && faq.length ? [] : toItems(o.items ?? o.features ?? o.steps ?? o.points ?? o.bullets);
    const block: SiteBlock = {
      type: str(o.type, 30).toLowerCase() || "section",
      heading: first(o, ["headline", "heading", "title"], 200),
      text: first(o, ["subheadline", "subheading", "text", "body", "description"], 3000),
      items,
      faq,
      table,
      cta: ctaLabel ? { label: ctaLabel, href: "#signup" } : null,
    };
    return block.heading || block.text || items.length || faq.length || table || block.cta ? [block] : [];
  });
}
