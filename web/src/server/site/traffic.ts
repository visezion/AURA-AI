import { sql } from "drizzle-orm";
import type { Db } from "@/db";
import { trafficDaily } from "@/db/schema";
import { publicBase } from "@/server/agents/util";

/** Cookieless page-view counter. Stores only daily aggregates: no IP, user agent or visitor id is kept. */

const BOT_RE = /bot|crawl|spider|preview|slurp|headless|facebookexternalhit|lighthouse|monitor|curl|wget|python-requests|httpclient/i;
export const isBot = (userAgent: string | null | undefined): boolean => !userAgent || BOT_RE.test(userAgent);

const TWO_PART_TLDS = new Set(["co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "co.in", "com.br", "com.ng", "co.za", "com.mx"]);

/** news.ycombinator.com -> ycombinator.com; www.google.co.uk -> google.co.uk. */
export function registrableDomain(host: string): string {
  const h = host.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  const parts = h.split(".");
  if (parts.length <= 2 || /^\d+(\.\d+){3}$/.test(h)) return h;
  const last2 = parts.slice(-2).join(".");
  return TWO_PART_TLDS.has(last2) ? parts.slice(-3).join(".") : last2;
}

const clip = (v: string | undefined | null, n = 80) => (v ?? "").trim().toLowerCase().replace(/[^\w.\-~ +]/g, "").slice(0, n);

export type Attribution = { source: string; medium: string; campaign: string };

export function detectSource(
  query: Record<string, string | string[] | undefined>,
  referer: string | null | undefined,
  ownHost: string = safeHost(publicBase()),
): Attribution {
  const q = (k: string) => clip(Array.isArray(query[k]) ? query[k]![0] : (query[k] as string | undefined));
  const source = q("utm_source");
  if (source) return { source, medium: q("utm_medium"), campaign: q("utm_campaign") };
  if (referer) {
    try {
      const host = new URL(referer).hostname;
      const domain = registrableDomain(host);
      if (domain && domain !== registrableDomain(ownHost) && host !== "localhost") return { source: domain.slice(0, 80), medium: "referral", campaign: q("utm_campaign") };
    } catch {
      /* malformed referer: direct */
    }
  }
  return { source: "direct", medium: "", campaign: q("utm_campaign") };
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/* In-memory flood guard: max hits counted per page per minute (per process). */
const WINDOW_MS = 60_000;
export const MAX_HITS_PER_MINUTE = 300;
const buckets = new Map<string, { windowStart: number; count: number }>();
export function allowHit(key: string, now = Date.now(), max = MAX_HITS_PER_MINUTE): boolean {
  const b = buckets.get(key);
  if (!b || now - b.windowStart >= WINDOW_MS) {
    if (buckets.size > 5000) buckets.clear();
    buckets.set(key, { windowStart: now, count: 1 });
    return true;
  }
  b.count++;
  return b.count <= max;
}
export const resetHitLimits = () => buckets.clear();

export type VisitInput = {
  organizationId: number;
  productId: number;
  /** Page slug; "" for the default (page-less) landing page. */
  path: string;
  pageId: number;
  variantKey: string;
  query?: Record<string, string | string[] | undefined>;
  referer?: string | null;
  userAgent?: string | null;
  method?: string;
  prefetch?: boolean;
  now?: Date;
};

/** Counts one visit. Returns false when ignored (bot, HEAD, prefetch, rate limit). */
export async function countVisit(db: Db, v: VisitInput): Promise<boolean> {
  if ((v.method ?? "GET").toUpperCase() === "HEAD" || v.prefetch || isBot(v.userAgent)) return false;
  const now = v.now ?? new Date();
  if (!allowHit(`${v.productId}:${v.path}`, now.getTime())) return false;
  const a = detectSource(v.query ?? {}, v.referer);
  await db
    .insert(trafficDaily)
    .values({
      organizationId: v.organizationId,
      productId: v.productId,
      day: now.toISOString().slice(0, 10),
      path: v.path.slice(0, 200),
      pageId: v.pageId,
      variantKey: v.variantKey.slice(0, 80),
      source: a.source,
      medium: a.medium,
      campaign: a.campaign,
      origin: "aura",
      visits: 1,
    })
    .onConflictDoUpdate({
      target: [trafficDaily.productId, trafficDaily.day, trafficDaily.path, trafficDaily.variantKey, trafficDaily.source, trafficDaily.medium, trafficDaily.campaign, trafficDaily.origin],
      set: { visits: sql`${trafficDaily.visits} + 1` },
    });
  return true;
}
