import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { actions, connectors, orgPolicies, posts } from "@/db/schema";
import { encryptSecret } from "@/server/crypto";
import { executeAction, publishDue } from "@/server/agents/publishing";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await createTestDb()));
afterAll(async () => close());
afterEach(() => {
  vi.unstubAllGlobals();
});

const past = (min: number) => new Date(Date.now() - min * 60_000);
const statusOf = async (id: number) => (await db.select().from(posts).where(eq(posts.id, id)))[0]!;

async function setup() {
  const org = await makeOrg(db, { autonomyLevel: 5, mode: "autonomous", zeroBudget: true });
  const product = await makeProduct(db, org.id, { name: "Widget" });
  await db.insert(connectors).values({ organizationId: org.id, kind: "mastodon", name: "Mastodon", status: "operational", config: { instanceUrl: "https://social.example" }, encryptedSecret: encryptSecret("token") });
  return { org, product };
}

describe("publish.due", () => {
  it("is not starved by posts that are already waiting on an action", async () => {
    const { org, product } = await setup();
    for (let i = 0; i < 55; i++) {
      const [p] = await db.insert(posts).values({ organizationId: org.id, productId: product.id, channel: "mastodon", body: `waiting ${i}`, status: "scheduled", scheduledAt: past(120 - i) }).returning();
      await db.insert(actions).values({ organizationId: org.id, productId: product.id, type: "publish_post", title: "t", payload: { postId: p!.id }, status: "needs_approval", decision: "needs_approval", idempotencyKey: `publish:post:${p!.id}` });
    }
    const [fresh] = await db.insert(posts).values({ organizationId: org.id, productId: product.id, channel: "mastodon", body: "A brand new post about Widget.", status: "scheduled", scheduledAt: past(1) }).returning();
    await publishDue(db);
    expect((await statusOf(fresh!.id)).status).not.toBe("scheduled");
  });

  it("respects the owner's social_publishing policy", async () => {
    const { org, product } = await setup();
    await db.insert(orgPolicies).values({ organizationId: org.id, category: "social_publishing", decision: "deny" });
    const [p] = await db.insert(posts).values({ organizationId: org.id, productId: product.id, channel: "mastodon", body: "Hello from Widget, a different post.", status: "scheduled", scheduledAt: past(1) }).returning();
    await publishDue(db);
    const row = await statusOf(p!.id);
    expect(row.status).toBe("failed");
    expect(row.lastError ?? "").not.toBe("");
  });

  it("publishes automatically at level 5 when the policy allows", async () => {
    const { org, product } = await setup();
    const [p] = await db.insert(posts).values({ organizationId: org.id, productId: product.id, channel: "mastodon", body: "Widget update: yet another distinct post.", status: "scheduled", scheduledAt: past(1) }).returning();
    await publishDue(db);
    expect((await statusOf(p!.id)).status).toBe("publishing");
    const [a] = await db.select().from(actions).where(eq(actions.idempotencyKey, `publish:post:${p!.id}`));
    expect(a!.decision).toBe("allow");
  });

  it("marks the connection as needing a reconnect when the service rejects the credentials, so no more posts are planned for it", async () => {
    const { org, product } = await setup();
    await db.update(connectors).set({ encryptedSecret: encryptSecret(JSON.stringify({ accessToken: "expired" })) }).where(eq(connectors.organizationId, org.id));
    const [p] = await db.insert(posts).values({ organizationId: org.id, productId: product.id, channel: "mastodon", body: "Widget: one more distinct post.", status: "scheduled", scheduledAt: past(1) }).returning();
    await publishDue(db);
    const [a] = await db.select().from(actions).where(eq(actions.idempotencyKey, `publish:post:${p!.id}`));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "The access token is invalid" }), { status: 401, headers: { "content-type": "application/json" } })));
    await expect(executeAction(db, a!.id)).rejects.toThrow(/rejected/);
    expect((await statusOf(p!.id)).status).toBe("failed");
    const [c] = await db.select().from(connectors).where(eq(connectors.organizationId, org.id));
    expect(c!.status).toBe("restricted");
    expect(c!.lastError).toMatch(/rejected/);
  });
});
