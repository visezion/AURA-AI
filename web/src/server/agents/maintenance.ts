import { eq, sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import { organizations, posts, products } from "@/db/schema";
import { postMediaRef } from "../connectors/media";
import { VISUAL_CHANNELS, bodyWithImage, pickPostImage } from "../creative/post-media";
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

/** Most scheduled posts given an image in one maintenance run. */
export const MEDIA_BACKFILL_LIMIT = 30;

/**
 * Agent-written posts scheduled for a visual channel before images were attached automatically have none.
 * Gives each one an image the same way new posts get one. Skips posts a person has edited the media of
 * (a removal is respected), posts due in the next few minutes (the publisher may be reading them),
 * and organisations that are paused or stopped.
 */
export async function attachMissingPostImages(db: Db): Promise<{ attached: number; skipped: number }> {
  const rows = await query<{ id: number; organization_id: number; product_id: number; body: string }>(
    db,
    sql`select p.id, p.organization_id, p.product_id, p.body
        from posts p join organizations o on o.id = p.organization_id
        where p.status = 'scheduled'
          and p.source in ('ai', 'template')
          and p.channel in (${sql.join(VISUAL_CHANNELS.map((c) => sql`${c}`), sql`, `)})
          and (p.scheduled_at is null or p.scheduled_at > now() + interval '5 minutes')
          and o.paused = false and o.emergency_stop = false
          and p.body !~* ${String.raw`\[\[\s*(image|video|asset)\s*:`}
          and not exists (select 1 from audit_log a where a.organization_id = p.organization_id
                          and a.action in ('post.media_set', 'post.media_removed') and a.target = 'post:' || p.id)
        order by p.scheduled_at nulls last, p.id
        limit ${MEDIA_BACKFILL_LIMIT}`,
  );
  let attached = 0;
  let skipped = 0;
  const orgs = new Map<number, typeof organizations.$inferSelect | undefined>();
  const prods = new Map<number, typeof products.$inferSelect | undefined>();
  for (const row of rows) {
    try {
      if (postMediaRef(row.body)) {
        skipped++;
        continue;
      }
      if (!orgs.has(row.organization_id)) orgs.set(row.organization_id, (await db.select().from(organizations).where(eq(organizations.id, row.organization_id)))[0]);
      if (!prods.has(row.product_id)) prods.set(row.product_id, (await db.select().from(products).where(eq(products.id, row.product_id)))[0]);
      const org = orgs.get(row.organization_id);
      const product = prods.get(row.product_id);
      if (!org || !product) {
        skipped++;
        continue;
      }
      const pick = await pickPostImage(db, org, product, { text: row.body });
      if (!pick.media) {
        skipped++;
        continue;
      }
      const updated = await db
        .update(posts)
        .set({ body: bodyWithImage(row.body, pick.media.assetId) })
        .where(sql`${posts.id} = ${row.id} and ${posts.status} = 'scheduled' and ${posts.body} = ${row.body}`)
        .returning({ id: posts.id });
      if (updated.length) attached++;
      else skipped++;
    } catch (err) {
      skipped++;
      console.error(`[maintenance] could not attach an image to post ${row.id}:`, err);
    }
  }
  return { attached, skipped };
}

/** Recurring housekeeping. Deletes only expired or finished technical records, and data past each organisation's retention period. */
export async function maintenance(
  db: Db,
): Promise<{ sessions: number; jobs: number; usage: number; rateLimits: number; retention: PurgeCounts; actions: { requeued: number; failed: number }; media: { attached: number; skipped: number } }> {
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
  const media = await attachMissingPostImages(db);
  return { sessions: sessions.length, jobs: jobs.length, usage: usage.length, rateLimits: rateLimits.length, retention, actions, media };
}
