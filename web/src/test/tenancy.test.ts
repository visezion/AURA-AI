import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct, makeUser } from "./db";
import type { Db } from "@/db";
import { actions, aiProviders, connectors, jobs, leads, posts } from "@/db/schema";
import { addKnowledge, decideAction, findKnowledge, loadOrgProduct, proposeAction } from "@/server/agents/framework";
import { loadConnector } from "@/server/connectors/registry";
import { checkProvider } from "@/server/ai/gateway";
import { cancelJob, enqueue, retryDeadJob } from "@/server/jobs/queue";
import { encryptSecret } from "@/server/crypto";

let db: Db;
let close: () => Promise<void>;
type Side = Awaited<ReturnType<typeof setup>>;
let A: Side;
let B: Side;

async function setup(name: string) {
  const org = await makeOrg(db, { name });
  const user = await makeUser(db, org.id);
  const product = await makeProduct(db, org.id);
  const [lead] = await db
    .insert(leads)
    .values({ organizationId: org.id, productId: product.id, email: `${name}@lead.test`, consent: true })
    .returning();
  const [post] = await db.insert(posts).values({ organizationId: org.id, productId: product.id, channel: "mastodon", body: `post of ${name}` }).returning();
  const [connector] = await db
    .insert(connectors)
    .values({
      organizationId: org.id,
      kind: "mastodon",
      name,
      config: { instanceUrl: "https://example.social" },
      encryptedSecret: encryptSecret(JSON.stringify({ accessToken: "tok" })),
    })
    .returning();
  const [provider] = await db.insert(aiProviders).values({ organizationId: org.id, kind: "ollama", name, billing: "free" }).returning();
  await addKnowledge(db, { organizationId: org.id, productId: product.id, kind: "fact", title: `Fact of ${name}`, content: "secret", status: "verified", createdBy: "test" });
  await addKnowledge(db, { organizationId: org.id, productId: null, kind: "brand", title: `Brand of ${name}`, status: "verified", createdBy: "test" });
  const a = await proposeAction(db, {
    organizationId: org.id,
    productId: product.id,
    type: "publish_post",
    title: "needs approval",
    payload: {},
    policy: { decision: "needs_approval", reasons: [] },
    idempotencyKey: `tenancy-${name}`,
  });
  const jobId = (await enqueue(db, "x", {}, { organizationId: org.id }))!;
  const deadId = (await enqueue(db, "x", {}, { organizationId: org.id }))!;
  await db.update(jobs).set({ status: "dead" }).where(eq(jobs.id, deadId));
  return { org, user, product, lead, post, connector, provider, actionId: a.id, jobId, deadId };
}

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  A = await setup("alpha");
  B = await setup("beta");
});
afterAll(() => close());

describe("cross-tenant denial", () => {
  it("loadOrgProduct returns null for another org's product, and the row for the own", async () => {
    expect(await loadOrgProduct(db, A.org.id, B.product.id)).toBeNull();
    expect(await loadOrgProduct(db, B.org.id, A.product.id)).toBeNull();
    const own = await loadOrgProduct(db, A.org.id, A.product.id);
    expect(own?.product.id).toBe(A.product.id);
    expect(own?.org.id).toBe(A.org.id);
  });

  it("findKnowledge (text search) never returns the other org's items", async () => {
    const mine = await findKnowledge(db, { organizationId: A.org.id, productId: A.product.id, text: "fact" });
    expect(mine.length).toBe(2);
    expect(mine.every((k) => k.organizationId === A.org.id)).toBe(true);
    // Asking for B's product id with A's org must not leak B's product-scoped facts.
    const probe = await findKnowledge(db, { organizationId: A.org.id, productId: B.product.id, text: "fact" });
    expect(probe.every((k) => k.organizationId === A.org.id)).toBe(true);
    expect(probe.some((k) => k.title.includes("beta"))).toBe(false);
  });

  // BUG: framework.ts findKnowledge uses sql`0` as the ORDER BY expression when no `text` is given,
  // which Postgres reads as "ORDER BY position 0" and rejects. productBrief/verifiedFactText hit this.
  it("findKnowledge without text does not error and is org-scoped", async () => {
    const mine = await findKnowledge(db, { organizationId: A.org.id, productId: A.product.id });
    expect(mine.length).toBe(2);
    expect(mine.every((k) => k.organizationId === A.org.id)).toBe(true);
  });

  it("decideAction on another org's action is false and leaves it unchanged", async () => {
    expect(await decideAction(db, { organizationId: A.org.id, actionId: B.actionId, userId: A.user.id, approve: true })).toBe(false);
    const [row] = await db.select().from(actions).where(eq(actions.id, B.actionId));
    expect(row.status).toBe("needs_approval");
    expect(row.decidedBy).toBeNull();
    const queued = await db.select().from(jobs).where(eq(jobs.idempotencyKey, `action.execute:${B.actionId}`));
    expect(queued).toHaveLength(0);
  });

  it("cancelJob / retryDeadJob with the wrong org are no-ops", async () => {
    expect(await cancelJob(db, B.jobId, A.org.id)).toBe(false);
    expect((await db.select().from(jobs).where(eq(jobs.id, B.jobId)))[0].status).toBe("queued");
    expect(await retryDeadJob(db, B.deadId, A.org.id)).toBe(false);
    expect((await db.select().from(jobs).where(eq(jobs.id, B.deadId)))[0].status).toBe("dead");
    // positive control
    expect(await cancelJob(db, A.jobId, A.org.id)).toBe(true);
    expect(await retryDeadJob(db, A.deadId, A.org.id)).toBe(true);
  });

  it("loadConnector with the wrong org is null", async () => {
    expect(await loadConnector(db, A.org.id, B.connector.id)).toBeNull();
    const own = await loadConnector(db, B.org.id, B.connector.id);
    expect(own?.publishing).toBeDefined();
  });

  it("checkProvider with the wrong org says Provider not found", async () => {
    const r = await checkProvider(db, A.org.id, B.provider.id);
    expect(r).toEqual({ ok: false, models: [], error: "Provider not found" });
    const [p] = await db.select().from(aiProviders).where(eq(aiProviders.id, B.provider.id));
    expect(p.lastCheckAt).toBeNull();
  });
});
