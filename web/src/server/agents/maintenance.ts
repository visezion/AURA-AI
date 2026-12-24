import { sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import { enqueue } from "../jobs/queue";
import { purgeExpiredData, type PurgeCounts } from "../revenue/retention";

/** Most times an approved action is re-queued after its job died or was cancelled, before it is given up. */
export const MAX_ACTION_RESCUES = 3;

/**
 * An approved action whose execute job is dead, cancelled or gone (retries used up, emergency stop, crash)
 * would stay "approved" with its post stuck in "publishing" forever: nothing else looks at it again.
 * Re-queues it (at most MAX_ACTION_RESCUES times, hourly), then fails the action and its post.
 */
export async function rescueStuckActions(db: Db): Promise<{ requeued: number; failed: number }> {
  const stuck = await query<{ id: number; organization_id: number; type: string; rescues: number }>(
    db,
    sql`select a.id, a.organization_id, a.type,
          (select count(*)::int from jobs r where r.idempotency_key like 'action.execute:' || a.id || ':rescue:%') as rescues
        from actions a join organizations o on o.id = a.organization_id
        where a.type in ('publish_post', 'send_email') and a.status in ('approved', 'executing')
          and o.paused = false and o.emergency_stop = false
          and coalesce(a.decided_at, a.created_at) < now() - interval '30 minutes'
          and not exists (select 1 from jobs j where j.kind = 'action.execute' and j.organization_id = a.organization_id
                          and j.payload->>'actionId' = a.id::text and j.status in ('queued', 'running'))
        limit 100`,
  );
  let requeued = 0;
  let failed = 0;
  for (const a of stuck) {
    if (Number(a.rescues) >= MAX_ACTION_RESCUES) {
      const why = "Gave up: the publish job kept failing or was cancelled. Check the connection, then post it by hand.";
      await query(db, sql`update actions set status = 'failed', error = ${why} where id = ${a.id} and status in ('approved', 'executing')`);
      if (a.type === "publish_post") {
        await query(
          db,
          sql`update posts set status = 'failed', last_error = ${why} where organization_id = ${a.organization_id} and status = 'publishing'
              and id = (select (payload->>'postId')::int from actions where id = ${a.id})`,
        );
      }
      failed++;
      continue;
    }
    const id = await enqueue(db, "action.execute", { actionId: a.id }, {
      organizationId: a.organization_id,
      idempotencyKey: `action.execute:${a.id}:rescue:${Number(a.rescues) + 1}`,
      maxAttempts: 4,
      priority: 4,
    });
    if (id) requeued++;
  }
  return { requeued, failed };
}

/** Recurring housekeeping. Deletes only expired or finished technical records, and data past each organisation's retention period. */
export async function maintenance(
  db: Db,
): Promise<{ sessions: number; jobs: number; usage: number; rateLimits: number; retention: PurgeCounts; actions: { requeued: number; failed: number } }> {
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
  const actions = await rescueStuckActions(db);
  return { sessions: sessions.length, jobs: jobs.length, usage: usage.length, rateLimits: rateLimits.length, retention, actions };
}
