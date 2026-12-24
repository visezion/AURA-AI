import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct, makeUser } from "./db";
import type { Db } from "@/db";
import { actions, jobs } from "@/db/schema";
import { decideAction, proposeAction } from "@/server/agents/framework";

let db: Db;
let close: () => Promise<void>;
let orgId: number;
let productId: number;
let userId: number;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  orgId = (await makeOrg(db)).id;
  productId = (await makeProduct(db, orgId)).id;
  userId = (await makeUser(db, orgId)).id;
});
afterAll(() => close());

const propose = (key: string, decision: "allow" | "needs_approval" | "deny" | "simulate" | "manual") =>
  proposeAction(db, {
    organizationId: orgId,
    productId,
    type: "publish_post",
    title: "t",
    payload: { postId: 1 },
    policy: { decision, reasons: ["r"] },
    idempotencyKey: key,
  });
const jobsFor = (id: number) => db.select().from(jobs).where(eq(jobs.idempotencyKey, `action.execute:${id}`));

describe("proposeAction", () => {
  it("allow => approved and exactly one action.execute job", async () => {
    const r = await propose("a-allow", "allow");
    expect(r.created).toBe(true);
    expect(r.status).toBe("approved");
    const j = await jobsFor(r.id);
    expect(j).toHaveLength(1);
    expect(j[0].kind).toBe("action.execute");
    expect(j[0].organizationId).toBe(orgId);
    expect(j[0].payload).toEqual({ actionId: r.id });
  });

  it("same idempotency key twice => created:false, one row, one job", async () => {
    const first = await propose("a-idem", "allow");
    const second = await propose("a-idem", "allow");
    expect(second.created).toBe(false);
    expect(second.id).toBe(first.id);
    expect(await db.select().from(actions).where(eq(actions.idempotencyKey, "a-idem"))).toHaveLength(1);
    expect(await jobsFor(first.id)).toHaveLength(1);
  });

  it("needs_approval => no job until approved, then exactly one", async () => {
    const r = await propose("a-needs", "needs_approval");
    expect(r.status).toBe("needs_approval");
    expect(await jobsFor(r.id)).toHaveLength(0);
    expect(await decideAction(db, { organizationId: orgId, actionId: r.id, userId, approve: true })).toBe(true);
    expect(await jobsFor(r.id)).toHaveLength(1);
    const [row] = await db.select().from(actions).where(eq(actions.id, r.id));
    expect(row.status).toBe("approved");
    expect(row.decidedBy).toBe(userId);
    // deciding twice does nothing
    expect(await decideAction(db, { organizationId: orgId, actionId: r.id, userId, approve: true })).toBe(false);
    expect(await jobsFor(r.id)).toHaveLength(1);
  });

  it("reject => rejected, no job", async () => {
    const r = await propose("a-reject", "needs_approval");
    expect(await decideAction(db, { organizationId: orgId, actionId: r.id, userId, approve: false })).toBe(true);
    const [row] = await db.select().from(actions).where(eq(actions.id, r.id));
    expect(row.status).toBe("rejected");
    expect(await jobsFor(r.id)).toHaveLength(0);
  });

  it("simulate => payload.simulate true and queued", async () => {
    const r = await propose("a-sim", "simulate");
    const [row] = await db.select().from(actions).where(eq(actions.id, r.id));
    expect(row.payload.simulate).toBe(true);
    expect(row.payload.postId).toBe(1);
    expect(await jobsFor(r.id)).toHaveLength(1);
    const allow = await propose("a-sim2", "allow");
    const [row2] = await db.select().from(actions).where(eq(actions.id, allow.id));
    expect(row2.payload.simulate).toBe(false);
  });

  it("deny => blocked and manual => manual, with no jobs", async () => {
    const d = await propose("a-deny", "deny");
    const m = await propose("a-manual", "manual");
    expect(d.status).toBe("blocked");
    expect(m.status).toBe("manual");
    expect(await jobsFor(d.id)).toHaveLength(0);
    expect(await jobsFor(m.id)).toHaveLength(0);
  });
});

describe("resolveLocalTrackedLinks", () => {
  it("swaps this computer's tracking links for their targets, scoped to the organization", async () => {
    const { createTrackedLink, resolveLocalTrackedLinks } = await import("@/server/analytics");
    const link = await createTrackedLink(db, { organizationId: orgId, productId, postId: null, targetUrl: "https://github.com/visezion/mailbridge" });
    expect(link.url).toMatch(/^http:\/\/localhost:3000\/l\//);
    const text = `Try it: ${link.url} (and http://localhost:3000/l/unknown1)`;
    expect(await resolveLocalTrackedLinks(db, orgId, text)).toBe("Try it: https://github.com/visezion/mailbridge (and http://localhost:3000/l/unknown1)");
    const other = (await makeOrg(db)).id;
    expect(await resolveLocalTrackedLinks(db, other, text)).toBe(text);
  });
});
