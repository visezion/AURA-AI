import { and, eq, gte, isNotNull, ne, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { connectors, emailMessages, outreachMessages, pages, posts, type Channel, type Connector, type ConnectorKind } from "@/db/schema";
import { CHANNEL_KINDS, CONNECTOR_CATALOG, type CatalogEntry } from "../connectors/registry";

export const CONNECTOR_STATES = ["live", "tested", "awaiting configuration", "draft only", "credentials expired", "needs attention", "unsupported"] as const;
export type ConnectorState = (typeof CONNECTOR_STATES)[number];

export const LIVE_WINDOW_DAYS = 30;

const EXPIRED = /\b401\b|unauthori[sz]ed|expired|invalid[_ ]token|revoked/i;

type RowFacts = Pick<Connector, "kind" | "status" | "config" | "lastError" | "lastCheckAt">;

/** True when the stored expiry date passed, or the last test failed with a 401 / expired-token style error. */
export function credentialsExpired(row: RowFacts, now = new Date()): boolean {
  const exp = row.config?.expiresAt;
  if (typeof exp === "string" && exp && !Number.isNaN(Date.parse(exp)) && Date.parse(exp) < now.getTime()) return true;
  return row.status !== "operational" && !!row.lastError && EXPIRED.test(row.lastError);
}

/**
 * Honest state of one channel.
 * live: an operational connector AND a real publish/send succeeded in the last 30 days.
 * tested: operational (connection test passed) but no real publish/send in that window.
 * awaiting configuration: supported channel without any connector row.
 * draft only: manual channels (Instagram, YouTube): AURA writes drafts, a person posts.
 * credentials expired: no operational connector and the best one has expired credentials.
 * needs attention: connector rows exist but none is operational for another reason.
 * unsupported: the connector kind cannot publish to this channel.
 */
export function classifyChannel(entry: Pick<CatalogEntry, "support" | "kinds">, rows: RowFacts[], lastRealSuccess: Date | null, now = new Date()): { state: ConnectorState; detail: string } {
  if (entry.support === "manual") return { state: "draft only", detail: "AURA writes drafts; a person posts them." };
  if (entry.kinds.length === 0) return { state: "unsupported", detail: "No integration exists for this channel." };
  const mine = rows.filter((r) => entry.kinds.includes(r.kind));
  if (mine.length === 0) return { state: "awaiting configuration", detail: "Not connected yet." };
  const operational = mine.filter((r) => r.status === "operational" && !credentialsExpired(r, now));
  if (operational.length > 0) {
    const cutoff = now.getTime() - LIVE_WINDOW_DAYS * 86_400_000;
    if (lastRealSuccess && lastRealSuccess.getTime() >= cutoff) return { state: "live", detail: `Last real publish or send ${lastRealSuccess.toISOString().slice(0, 10)}.` };
    return { state: "tested", detail: "The connection test passed; nothing real has been published or sent in the last 30 days." };
  }
  if (mine.some((r) => credentialsExpired(r, now))) return { state: "credentials expired", detail: "Reconnect this account." };
  return { state: "needs attention", detail: mine.find((r) => r.lastError)?.lastError ?? "The last connection test did not pass." };
}

/** Connector kinds that exist as rows but can never publish or send (state shown on a per-account basis). */
export const UNSUPPORTED_KINDS: ConnectorKind[] = ["manual"];
/** Website-publishing and data connectors: not a social channel, so they are judged on their own connection state. */
const STANDALONE_KINDS: ConnectorKind[] = ["github", "webhook", "imap", "search_console"];

export type ChannelStatus = { channel: CatalogEntry["channel"]; label: string; state: ConnectorState; detail: string; lastRealSuccess: Date | null; accounts: number };

/** Most recent real publish/send per channel, from posts, email messages, outreach messages and pages. */
export async function lastRealSuccessByChannel(db: Db, organizationId: number, now = new Date()): Promise<Map<string, Date>> {
  const since = new Date(now.getTime() - LIVE_WINDOW_DAYS * 86_400_000);
  const out = new Map<string, Date>();
  const bump = (k: string, d: Date | null) => {
    if (d && (!out.get(k) || out.get(k)! < d)) out.set(k, d);
  };
  const postRows = await db
    .select({ channel: posts.channel, at: sql<Date>`max(${posts.publishedAt})` })
    .from(posts)
    .where(and(eq(posts.organizationId, organizationId), eq(posts.status, "published"), isNotNull(posts.externalId), ne(posts.externalId, ""), gte(posts.publishedAt, since)))
    .groupBy(posts.channel);
  for (const r of postRows) bump(r.channel, r.at ? new Date(r.at) : null);
  const [mail] = await db
    .select({ at: sql<Date>`max(${emailMessages.sentAt})` })
    .from(emailMessages)
    .where(and(eq(emailMessages.organizationId, organizationId), eq(emailMessages.status, "sent"), isNotNull(emailMessages.providerMessageId), gte(emailMessages.sentAt, since)));
  bump("email", mail?.at ? new Date(mail.at) : null);
  const [outreach] = await db
    .select({ at: sql<Date>`max(${outreachMessages.sentAt})` })
    .from(outreachMessages)
    .where(and(eq(outreachMessages.organizationId, organizationId), eq(outreachMessages.status, "sent"), ne(outreachMessages.messageId, ""), gte(outreachMessages.sentAt, since)));
  bump("email", outreach?.at ? new Date(outreach.at) : null);
  const [page] = await db
    .select({ at: sql<Date>`max(${pages.publishedAt})` })
    .from(pages)
    .where(and(eq(pages.organizationId, organizationId), eq(pages.status, "published"), ne(pages.externalId, ""), gte(pages.publishedAt, since)));
  bump("blog", page?.at ? new Date(page.at) : null);
  return out;
}

/** The status matrix for every catalog channel. */
export async function connectorMatrix(db: Db, organizationId: number, now = new Date()): Promise<ChannelStatus[]> {
  const rows = await db.select().from(connectors).where(eq(connectors.organizationId, organizationId));
  const real = await lastRealSuccessByChannel(db, organizationId, now);
  return CONNECTOR_CATALOG.map((entry) => {
    const last = real.get(entry.channel) ?? null;
    const { state, detail } = classifyChannel(entry, rows, last, now);
    return { channel: entry.channel, label: entry.label, state, detail, lastRealSuccess: last, accounts: rows.filter((r) => entry.kinds.includes(r.kind)).length };
  });
}

/** Channel a connector kind publishes to, for the per-account column. */
export function channelOfKind(kind: ConnectorKind): Channel | null {
  for (const [ch, kinds] of Object.entries(CHANNEL_KINDS) as [Channel, ConnectorKind[]][]) if (kinds.includes(kind)) return ch;
  return null;
}

/** State of one connected account, using its channel's real-success evidence. */
export function accountState(row: RowFacts, real: Map<string, Date>, now = new Date()): { state: ConnectorState; detail: string } {
  if (UNSUPPORTED_KINDS.includes(row.kind)) return { state: "unsupported", detail: "AURA cannot publish through this connector." };
  if (STANDALONE_KINDS.includes(row.kind)) return classifyChannel({ support: "supported", kinds: [row.kind] }, [row], real.get(row.kind) ?? null, now);
  const ch = channelOfKind(row.kind);
  if (!ch) return { state: "unsupported", detail: "Used for reading data, not for publishing." };
  return classifyChannel({ support: "supported", kinds: CHANNEL_KINDS[ch] }, [row], real.get(ch) ?? null, now);
}

export const STATE_TONE: Record<ConnectorState, "green" | "sky" | "grey" | "amber" | "red"> = {
  live: "green",
  tested: "sky",
  "awaiting configuration": "grey",
  "draft only": "amber",
  "credentials expired": "red",
  "needs attention": "red",
  unsupported: "grey",
};
