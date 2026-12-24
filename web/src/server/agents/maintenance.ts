import { sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import { purgeExpiredData, type PurgeCounts } from "../revenue/retention";

/** Recurring housekeeping. Deletes only expired or finished technical records, and data past each organisation's retention period. */
export async function maintenance(
  db: Db,
): Promise<{ sessions: number; jobs: number; usage: number; rateLimits: number; retention: PurgeCounts }> {
  const sessions = await query<{ id: string }>(db, sql`delete from sessions where expires_at < now() returning id`);
  const jobs = await query<{ id: number }>(
    db,
    sql`delete from jobs where status in ('succeeded', 'cancelled') and coalesce(finished_at, updated_at) < now() - interval '14 days' returning id`,
  );
  // Cost stays on the row: a call that never finished may still have been billed.
  const usage = await query<{ id: number }>(
    db,
    sql`update ai_usage set status = 'error', error = 'Call did not finish'
        where status = 'reserved' and created_at < now() - interval '2 hours' returning id`,
  );
  const rateLimits = await query<{ key: string }>(db, sql`delete from rate_limits where window_start < now() - interval '1 day' returning key`);
  const retention = await purgeExpiredData(db);
  return { sessions: sessions.length, jobs: jobs.length, usage: usage.length, rateLimits: rateLimits.length, retention };
}
