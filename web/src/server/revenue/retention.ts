import { sql } from "drizzle-orm";
import { query, type Db } from "@/db";

export const RETENTION_MIN_DAYS = 30;
export const RETENTION_MAX_DAYS = 1825;
export const RETENTION_DEFAULT_DAYS = 400;
const BATCH = 1000;
const MAX_BATCHES = 50;

export type PurgeCounts = { conversions: number; trafficDaily: number; evidence: number; inboundMessages: number };

/** Deletes in batches (so a large purge never holds one long lock); returns the number of rows removed. */
async function purgeBatched(db: Db, table: string, column: string, orgId: number, cutoff: Date, byDay = false): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const rows = await query<{ n: number }>(
      db,
      sql`with doomed as (
            select ctid from ${sql.raw(table)}
            where organization_id = ${orgId} and ${sql.raw(column)} < ${byDay ? cutoff.toISOString().slice(0, 10) : cutoff.toISOString()}
            limit ${BATCH}
          ), gone as (
            delete from ${sql.raw(table)} where ctid in (select ctid from doomed) returning 1
          ) select count(*)::int as n from gone`,
    );
    const n = Number(rows[0]?.n ?? 0);
    total += n;
    if (n < BATCH) break;
  }
  return total;
}

/** Applies each organisation's retentionDays to conversions, traffic counters, evidence and inbound mail. */
export async function purgeExpiredData(db: Db, now = new Date()): Promise<PurgeCounts> {
  const orgs = await query<{ id: number; days: number }>(db, sql`select id, retention_days as days from organizations`);
  const out: PurgeCounts = { conversions: 0, trafficDaily: 0, evidence: 0, inboundMessages: 0 };
  for (const o of orgs) {
    const days = Math.min(RETENTION_MAX_DAYS, Math.max(RETENTION_MIN_DAYS, Number(o.days) || RETENTION_DEFAULT_DAYS));
    const cutoff = new Date(now.getTime() - days * 86_400_000);
    out.conversions += await purgeBatched(db, "conversions", "occurred_at", o.id, cutoff);
    out.trafficDaily += await purgeBatched(db, "traffic_daily", "day", o.id, cutoff, true);
    out.evidence += await purgeBatched(db, "evidence", "collected_at", o.id, cutoff);
    out.inboundMessages += await purgeBatched(db, "inbound_messages", "received_at", o.id, cutoff);
  }
  return out;
}
