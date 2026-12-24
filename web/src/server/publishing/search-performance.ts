import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { connectors, keywords } from "@/db/schema";
import { isoDate } from "../agents/util";
import { loadConnector } from "../connectors/registry";
import type { SearchRow } from "../connectors/search-console";

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

export type SearchSyncResult =
  | { state: "not_connected" }
  | { state: "error"; message: string }
  | { state: "ok"; rows: number; matched: number; clicks: number; impressions: number };

/** Adds Search Console numbers to the keywords they match (signals gsc_clicks, gsc_impressions, gsc_position). */
export function applyRowsToSignals(rows: SearchRow[], list: { id: number; keyword: string; signals: Record<string, number> }[]): Map<number, Record<string, number>> {
  const byQuery = new Map<string, { clicks: number; impressions: number; posWeighted: number }>();
  for (const r of rows) {
    const q = norm(r.query);
    const cur = byQuery.get(q) ?? { clicks: 0, impressions: 0, posWeighted: 0 };
    cur.clicks += r.clicks;
    cur.impressions += r.impressions;
    cur.posWeighted += r.position * Math.max(1, r.impressions);
    byQuery.set(q, cur);
  }
  const out = new Map<number, Record<string, number>>();
  for (const k of list) {
    const hit = byQuery.get(norm(k.keyword));
    if (!hit) continue;
    out.set(k.id, {
      ...k.signals,
      gsc_clicks: Math.round(hit.clicks),
      gsc_impressions: Math.round(hit.impressions),
      gsc_position: Math.round((hit.posWeighted / Math.max(1, hit.impressions)) * 10) / 10,
    });
  }
  return out;
}

/** The product's Search Console connector, when the owner connected one. */
export async function searchConsoleFor(db: Db, organizationId: number) {
  const [row] = await db
    .select()
    .from(connectors)
    .where(and(eq(connectors.organizationId, organizationId), eq(connectors.kind, "search_console"), eq(connectors.status, "operational")))
    .orderBy(connectors.id)
    .limit(1);
  return row ?? null;
}

/** Pulls the last 28 days of search analytics and stores matching numbers on the keywords. Honest "not_connected" otherwise. */
export async function syncSearchPerformance(db: Db, organizationId: number, productId: number, signal?: AbortSignal): Promise<SearchSyncResult> {
  const row = await searchConsoleFor(db, organizationId);
  if (!row) return { state: "not_connected" };
  const loaded = await loadConnector(db, organizationId, row.id);
  if (!loaded?.searchConsole) return { state: "not_connected" };
  try {
    const end = new Date(Date.now() - 2 * 86_400_000); // Search Console data lags about two days
    const start = new Date(end.getTime() - 27 * 86_400_000);
    const rows = await loaded.searchConsole.searchAnalytics({ startDate: isoDate(start), endDate: isoDate(end), rowLimit: 1000 }, signal);
    const list = await db.select().from(keywords).where(and(eq(keywords.organizationId, organizationId), eq(keywords.productId, productId)));
    const updates = applyRowsToSignals(rows, list);
    for (const [id, signals] of updates) await db.update(keywords).set({ signals }).where(and(eq(keywords.id, id), eq(keywords.organizationId, organizationId)));
    return { state: "ok", rows: rows.length, matched: updates.size, clicks: rows.reduce((a, r) => a + r.clicks, 0), impressions: rows.reduce((a, r) => a + r.impressions, 0) };
  } catch (err) {
    return { state: "error", message: err instanceof Error ? err.message : "Search Console request failed" };
  }
}
