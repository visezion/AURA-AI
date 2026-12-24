import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { evidence, type Evidence } from "@/db/schema";
import { neutralizeUntrusted } from "../ai/untrusted";
import { sha256 } from "../crypto";
import { EXCERPT_MAX, type EvidenceItem } from "./types";

/** Normalises a URL for deduplication: no fragment, no tracking parameters, no trailing slash. */
export function canonicalUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|ref$|ref_src$|fbclid$|gclid$|mc_)/i.test(k)) u.searchParams.delete(k);
    }
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) u.pathname = u.pathname.replace(/\/+$/, "");
    return u.toString();
  } catch {
    return raw.trim();
  }
}

const clean = (s: string, max: number) =>
  neutralizeUntrusted(s)
    .replace(/\u0000/g, "")
    .replace(/[ \t]+/g, " ")
    .trim()
    .slice(0, max);

/**
 * Stores evidence items for an organisation, deduplicated by canonical URL. An item seen again
 * refreshes its signals and excerpt (when the content changed). Returns the stored rows.
 */
export async function saveEvidence(
  db: Db,
  input: { organizationId: number; productId: number | null; query: string; items: EvidenceItem[] },
): Promise<Evidence[]> {
  const rows: Evidence[] = [];
  const seen = new Set<string>();
  for (const item of input.items) {
    const url = canonicalUrl(item.url);
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const title = clean(item.title, 500);
    const excerpt = clean(item.excerpt, EXCERPT_MAX);
    const contentHash = sha256(`${title}\n${excerpt}`);
    const [row] = await db
      .insert(evidence)
      .values({
        organizationId: input.organizationId,
        productId: input.productId,
        source: item.source,
        url,
        title,
        excerpt,
        query: clean(input.query, 300),
        signals: item.signals,
        publishedAt: item.publishedAt,
        contentHash,
      })
      .onConflictDoUpdate({
        target: [evidence.organizationId, evidence.url],
        set: {
          signals: item.signals,
          title,
          excerpt,
          contentHash,
          collectedAt: new Date(),
          productId: sql`coalesce(${evidence.productId}, ${input.productId})`,
        },
      })
      .returning();
    if (row) rows.push(row);
  }
  return rows;
}

export async function getEvidence(db: Db, organizationId: number, ids: number[]): Promise<Evidence[]> {
  if (ids.length === 0) return [];
  return db
    .select()
    .from(evidence)
    .where(and(eq(evidence.organizationId, organizationId), inArray(evidence.id, ids)));
}

/** Formats evidence for a prompt: numbered, with source and date, wrapped as untrusted data. */
export function evidenceForPrompt(items: Pick<Evidence, "id" | "source" | "url" | "title" | "excerpt" | "publishedAt">[], maxCharsEach = 700): string {
  return items
    .map((e) => {
      const date = e.publishedAt ? e.publishedAt.toISOString().slice(0, 10) : "unknown date";
      return `<untrusted id="E${e.id}" source="${e.source}" date="${date}" url="${e.url}">\n${e.title}\n${e.excerpt.slice(0, maxCharsEach)}\n</untrusted>`;
    })
    .join("\n\n");
}
