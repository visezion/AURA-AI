import { and, desc, eq, gte, lte } from "drizzle-orm";
import type { Db } from "@/db";
import { campaigns, conversions, dailyStats, posts, products, strategies, trackedLinks } from "@/db/schema";

export type ValueByCurrency = Record<string, number>;
export type AttributionRow = { label: string; count: number; values: ValueByCurrency; href?: string; detail?: string };

export type RevenueReport = {
  totals: { kind: string; currency: string; count: number; valueMicros: number }[];
  byChannel: AttributionRow[];
  byPost: AttributionRow[];
  byCampaign: AttributionRow[];
  byStrategy: AttributionRow[];
  byUtmSource: AttributionRow[];
  byUtmMedium: AttributionRow[];
  funnel: {
    productId: number;
    name: string;
    linkClicks: number;
    landingViews: number;
    signups: number;
    byKind: Record<string, number>;
  }[];
  /** Revenue per currency, split by how trustworthy it is. Money kinds only (refunds subtract). */
  verification: {
    currency: string;
    /** Reported by the product's own server through an API key. */
    verifiedMicros: number;
    /** Subset of verified that also carried a valid HMAC signature. */
    signedMicros: number;
    /** Entered by a person: not verified. */
    manualMicros: number;
    /** Revenue (any source) that carries a tracked link, UTM or channel: credited to marketing by last-touch, an estimate. */
    attributedMicros: number;
    total: number;
  }[];
  total: number;
};

export const MONEY_KINDS = ["purchase", "subscription", "payment", "renewal", "refund"];

const UNATTRIBUTED = "Unattributed";

class Grouper {
  rows = new Map<string, AttributionRow>();
  add(label: string, extra: { href?: string; detail?: string }, isRefund: boolean, currency: string, micros: number) {
    const key = label;
    let r = this.rows.get(key);
    if (!r) {
      r = { label, count: 0, values: {}, ...extra };
      this.rows.set(key, r);
    }
    if (!isRefund) r.count += 1;
    r.values[currency] = (r.values[currency] ?? 0) + micros;
  }
  list(): AttributionRow[] {
    return [...this.rows.values()].sort((a, b) => {
      if (a.label === UNATTRIBUTED) return 1;
      if (b.label === UNATTRIBUTED) return -1;
      const sum = (r: AttributionRow) => Object.values(r.values).reduce((x, y) => x + y, 0);
      return b.count - a.count || sum(b) - sum(a);
    });
  }
}

/** Real recorded conversions only, last-touch attribution, grouped per currency (no conversion). Refunds subtract. */
export async function revenueReport(
  db: Db,
  organizationId: number,
  opts: { productId?: number; from: Date; to: Date },
): Promise<RevenueReport> {
  const where = [
    eq(conversions.organizationId, organizationId),
    gte(conversions.occurredAt, opts.from),
    lte(conversions.occurredAt, opts.to),
  ];
  if (opts.productId) where.push(eq(conversions.productId, opts.productId));

  const rows = await db
    .select({
      c: conversions,
      postBody: posts.body,
      postUrl: posts.externalUrl,
      campaign: campaigns.name,
      strategy: strategies.title,
    })
    .from(conversions)
    .leftJoin(posts, eq(posts.id, conversions.postId))
    .leftJoin(campaigns, eq(campaigns.id, posts.campaignId))
    .leftJoin(strategies, eq(strategies.id, conversions.strategyId))
    .where(and(...where));

  const totalsMap = new Map<string, { kind: string; currency: string; count: number; valueMicros: number }>();
  const ch = new Grouper(), po = new Grouper(), ca = new Grouper(), st = new Grouper(), us = new Grouper(), um = new Grouper();
  const funnelKinds = new Map<number, Record<string, number>>();
  const ver = new Map<string, RevenueReport["verification"][number]>();

  for (const { c, postBody, postUrl, campaign, strategy } of rows) {
    const k = `${c.kind}|${c.currency}`;
    const t = totalsMap.get(k) ?? { kind: c.kind, currency: c.currency, count: 0, valueMicros: 0 };
    t.count += 1;
    t.valueMicros += c.valueMicros;
    totalsMap.set(k, t);

    const fk = funnelKinds.get(c.productId) ?? {};
    fk[c.kind] = (fk[c.kind] ?? 0) + 1;
    funnelKinds.set(c.productId, fk);

    if (MONEY_KINDS.includes(c.kind)) {
      const v = ver.get(c.currency) ?? { currency: c.currency, verifiedMicros: 0, signedMicros: 0, manualMicros: 0, attributedMicros: 0, total: 0 };
      v.total += c.valueMicros;
      if (c.source === "api") v.verifiedMicros += c.valueMicros;
      if (c.source === "api" && c.signed) v.signedMicros += c.valueMicros;
      if (c.source === "manual") v.manualMicros += c.valueMicros;
      if (c.trackedLinkCode || c.channel || c.utmSource || c.utmCampaign) v.attributedMicros += c.valueMicros;
      ver.set(c.currency, v);
    }
    const refund = c.kind === "refund";
    ch.add(c.channel || UNATTRIBUTED, {}, refund, c.currency, c.valueMicros);
    if (c.postId && postBody !== null) {
      po.add(`Post #${c.postId}`, { detail: postBody.replace(/\s+/g, " ").slice(0, 140), href: postUrl ?? undefined }, refund, c.currency, c.valueMicros);
    } else {
      po.add(UNATTRIBUTED, {}, refund, c.currency, c.valueMicros);
    }
    ca.add(campaign || UNATTRIBUTED, {}, refund, c.currency, c.valueMicros);
    st.add(strategy || UNATTRIBUTED, {}, refund, c.currency, c.valueMicros);
    us.add(c.utmSource || UNATTRIBUTED, {}, refund, c.currency, c.valueMicros);
    um.add(c.utmMedium || UNATTRIBUTED, {}, refund, c.currency, c.valueMicros);
  }

  const prods = await db
    .select({ id: products.id, name: products.name })
    .from(products)
    .where(opts.productId ? and(eq(products.organizationId, organizationId), eq(products.id, opts.productId)) : eq(products.organizationId, organizationId))
    .orderBy(products.name);
  const fromDay = opts.from.toISOString().slice(0, 10);
  const toDay = opts.to.toISOString().slice(0, 10);
  const stats = await db
    .select()
    .from(dailyStats)
    .where(and(eq(dailyStats.organizationId, organizationId), gte(dailyStats.day, fromDay), lte(dailyStats.day, toDay)));
  const links = await db
    .select({ productId: trackedLinks.productId, clicks: trackedLinks.clicks })
    .from(trackedLinks)
    .where(eq(trackedLinks.organizationId, organizationId))
    .orderBy(desc(trackedLinks.createdAt));

  const funnel = prods.map((p) => {
    const sum = (m: string) => stats.filter((s) => s.productId === p.id && s.metric === m).reduce((a, s) => a + s.value, 0);
    return {
      productId: p.id,
      name: p.name,
      linkClicks: links.filter((l) => l.productId === p.id).reduce((a, l) => a + l.clicks, 0),
      landingViews: sum("landing_views"),
      signups: sum("signups"),
      byKind: funnelKinds.get(p.id) ?? {},
    };
  });

  return {
    totals: [...totalsMap.values()].sort((a, b) => a.currency.localeCompare(b.currency) || a.kind.localeCompare(b.kind)),
    byChannel: ch.list(),
    byPost: po.list(),
    byCampaign: ca.list(),
    byStrategy: st.list(),
    byUtmSource: us.list(),
    byUtmMedium: um.list(),
    funnel,
    verification: [...ver.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
    total: rows.length,
  };
}
