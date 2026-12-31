import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { assets, posts } from "@/db/schema";

const gen = vi.hoisted(() => ({ calls: [] as unknown[][], next: 0 }));
vi.mock("@/server/creative/index", () => ({
  generateVideo: async (...a: unknown[]) => {
    gen.calls.push(a);
    return { ok: true, video: { id: gen.next }, subtitles: [], skipped: false, notes: [], usedAi: true, costMicros: 0 };
  },
}));
import { isStaleAd, refreshStaleVideos } from "@/server/creative/refresh";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await createTestDb()));
afterAll(async () => close());

const inMin = (m: number) => new Date(Date.now() + m * 60_000);

describe("refreshing old videos in posts still to publish", () => {
  it("knows an old ad video from a narrated one", () => {
    expect(isStaleAd({ template: "ad", silent: true })).toBe(true);
    expect(isStaleAd({ template: "ad", narrated: true })).toBe(false);
    expect(isStaleAd({ template: "news_short" })).toBe(false);
  });

  it("re-makes the old video and swaps it into every scheduled post using it, never a published or imminent one", async () => {
    const org = await makeOrg(db, { autonomyLevel: 5 });
    const product = await makeProduct(db, org.id);
    const video = async (name: string, spec: Record<string, unknown>) =>
      (await db.insert(assets).values({ organizationId: org.id, productId: product.id, kind: "video", mime: "video/mp4", sha256: name.padEnd(64, "0"), path: `x/${name}.mp4`, spec }).returning({ id: assets.id }))[0]!.id;
    const oldAd = await video("old", { template: "ad", format: "9:16", angle: "pain", silent: true });
    const newAd = await video("new", { template: "ad", format: "9:16", angle: "pain", narrated: true });
    const fresh = await video("fresh", { template: "ad", narrated: true });
    gen.next = fresh;
    const post = async (vid: number, status: "scheduled" | "published", at: Date) =>
      (await db.insert(posts).values({ organizationId: org.id, productId: product.id, channel: "bluesky", body: `Hello there\n\n[[video:${vid}]]`, status, scheduledAt: at }).returning({ id: posts.id }))[0]!.id;
    const a = await post(oldAd, "scheduled", inMin(60));
    const b = await post(oldAd, "scheduled", inMin(240));
    const soon = await post(oldAd, "scheduled", inMin(3));
    const done = await post(oldAd, "published", inMin(-60));
    const ok = await post(newAd, "scheduled", inMin(90));

    const r = await refreshStaleVideos(db, new Date(), { organizationId: org.id });
    expect(r).toMatchObject({ refreshed: 1, posts: 2 });
    expect(gen.calls).toHaveLength(1);
    expect(gen.calls[0]![3]).toMatchObject({ format: "9:16", angle: "pain", language: "en" });
    const body = async (id: number) => (await db.select().from(posts).where(eq(posts.id, id)))[0]!.body;
    expect(await body(a)).toBe(`Hello there\n\n[[video:${fresh}]]`);
    expect(await body(b)).toContain(`[[video:${fresh}]]`);
    expect(await body(soon)).toContain(`[[video:${oldAd}]]`);
    expect(await body(done)).toContain(`[[video:${oldAd}]]`);
    expect(await body(ok)).toContain(`[[video:${newAd}]]`);

    // Nothing old left in the window: nothing more is made.
    const again = await refreshStaleVideos(db, new Date(), { organizationId: org.id });
    expect(again.refreshed).toBe(0);
    expect(gen.calls).toHaveLength(1);
  });
});
