import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { assets, auditLog, posts } from "@/db/schema";
import { saveAsset } from "@/server/creative/storage";
import { createTestDb, makeOrg, makeProduct } from "./db";

vi.mock("server-only", () => ({}));
const { attachMissingPostImages } = await import("@/server/agents/maintenance");

let db: Db;
let close: () => Promise<void>;
let tmp: string;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aura-backfill-"));
  process.env.AURA_DATA_DIR = tmp;
});
afterAll(async () => {
  await close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const later = new Date(Date.now() + 2 * 86_400_000);

describe("attachMissingPostImages", () => {
  it("gives scheduled agent posts on visual channels an image, and leaves everything else alone", async () => {
    const org = await makeOrg(db, { autonomyLevel: 5 });
    const product = await makeProduct(db, org.id);
    const { asset } = await saveAsset(db, { organizationId: org.id, productId: product.id, kind: "og_image", title: "Headline", ext: "png", bytes: new Uint8Array([137, 80, 78, 71, 1]), width: 1200, height: 630, spec: {} });
    const mk = (over: Partial<typeof posts.$inferInsert>) =>
      db
        .insert(posts)
        .values({ organizationId: org.id, productId: product.id, channel: "mastodon", body: "A post about the product", status: "scheduled", source: "ai", scheduledAt: later, ...over })
        .returning()
        .then((r) => r[0]!);

    const target = await mk({});
    const text = await mk({ channel: "x" });
    const manual = await mk({ source: "manual" });
    const draft = await mk({ status: "draft" });
    const soon = await mk({ scheduledAt: new Date(Date.now() + 60_000) });
    const hasOne = await mk({ body: "Already has one\n\n[[image:999]]" });
    const removed = await mk({ channel: "bluesky" });
    await db.insert(auditLog).values({ organizationId: org.id, actorType: "user", actorId: "1", action: "post.media_removed", target: `post:${removed.id}` });

    const res = await attachMissingPostImages(db);
    expect(res.attached).toBe(1);

    const body = async (id: number) => (await db.select().from(posts).where(eq(posts.id, id)))[0]!.body;
    // The post gets a picture designed for it (a fresh social_image), not the old headline image.
    const attachedId = Number(/\[\[image:(\d+)\]\]$/.exec(await body(target.id))?.[1]);
    expect(attachedId).not.toBe(asset.id);
    const [made] = await db.select().from(assets).where(eq(assets.id, attachedId));
    expect(made).toMatchObject({ kind: "social_image", mime: "image/png", width: 1080, height: 1080 });
    for (const p of [text, manual, draft, soon, removed]) expect(await body(p.id)).toBe("A post about the product");
    expect(await body(hasOne.id)).toBe("Already has one\n\n[[image:999]]");

    // A second pass finds nothing left to do.
    expect((await attachMissingPostImages(db)).attached).toBe(0);
  });

  it("skips paused and emergency-stopped organisations", async () => {
    for (const over of [{ paused: true }, { emergencyStop: true }]) {
      const org = await makeOrg(db, { autonomyLevel: 5, ...over });
      const product = await makeProduct(db, org.id);
      await saveAsset(db, { organizationId: org.id, productId: product.id, kind: "og_image", title: "Headline", ext: "png", bytes: new Uint8Array([137, 80, 78, 71, 2]), width: 1200, height: 630, spec: {} });
      const [p] = await db
        .insert(posts)
        .values({ organizationId: org.id, productId: product.id, channel: "linkedin", body: "Quiet please", status: "scheduled", source: "ai", scheduledAt: later })
        .returning();
      await attachMissingPostImages(db);
      expect((await db.select().from(posts).where(eq(posts.id, p!.id)))[0]!.body).toBe("Quiet please");
    }
  });
});
