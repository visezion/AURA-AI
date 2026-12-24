import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { actions, jobs, posts } from "@/db/schema";
import { MAX_ACTION_RESCUES, rescueStuckActions } from "@/server/agents/maintenance";
import { enqueue } from "@/server/jobs/queue";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

const old = new Date(Date.now() - 3 * 3_600_000);

async function seed(orgOverrides: Parameters<typeof makeOrg>[1] = {}) {
  const org = await makeOrg(db, orgOverrides);
  const product = await makeProduct(db, org.id);
  const [post] = await db
    .insert(posts)
    .values({ organizationId: org.id, productId: product.id, channel: "mastodon", body: "hello world today", status: "publishing", scheduledAt: old })
    .returning();
  const [action] = await db
    .insert(actions)
    .values({
      organizationId: org.id,
      productId: product.id,
      type: "publish_post",
      title: "Publish",
      payload: { postId: post!.id },
      status: "approved",
      decision: "allow",
      idempotencyKey: `publish:post:${post!.id}`,
      createdAt: old,
    })
    .returning();
  return { org, post: post!, action: action! };
}

describe("rescueStuckActions", () => {
  it("re-queues an approved action whose execute job died, once per attempt, then gives up and fails the post", async () => {
    const { org, post, action } = await seed();
    const dead = await enqueue(db, "action.execute", { actionId: action.id }, { organizationId: org.id, idempotencyKey: `action.execute:${action.id}` });
    await db.update(jobs).set({ status: "dead" }).where(eq(jobs.id, dead!));

    expect(await rescueStuckActions(db)).toMatchObject({ requeued: 1, failed: 0 });
    // The new job is queued, so a second pass leaves it alone.
    expect(await rescueStuckActions(db)).toMatchObject({ requeued: 0, failed: 0 });

    for (let i = 2; i <= MAX_ACTION_RESCUES; i++) {
      await db.update(jobs).set({ status: "dead" }).where(eq(jobs.kind, "action.execute"));
      expect((await rescueStuckActions(db)).requeued).toBe(1);
    }
    await db.update(jobs).set({ status: "dead" }).where(eq(jobs.kind, "action.execute"));
    expect(await rescueStuckActions(db)).toMatchObject({ requeued: 0, failed: 1 });
    const [a] = await db.select().from(actions).where(eq(actions.id, action.id));
    const [p] = await db.select().from(posts).where(eq(posts.id, post.id));
    expect(a!.status).toBe("failed");
    expect(p!.status).toBe("failed");
  });

  it("leaves paused organizations and actions with a live job alone", async () => {
    const paused = await seed({ paused: true });
    const live = await seed();
    await enqueue(db, "action.execute", { actionId: live.action.id }, { organizationId: live.org.id, idempotencyKey: `action.execute:${live.action.id}` });
    await rescueStuckActions(db);
    const rows = await db.select().from(jobs).where(eq(jobs.organizationId, paused.org.id));
    expect(rows).toHaveLength(0);
    const liveJobs = await db.select().from(jobs).where(eq(jobs.organizationId, live.org.id));
    expect(liveJobs).toHaveLength(1);
  });
});
