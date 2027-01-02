import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { assets, posts, trackedLinks } from "@/db/schema";
import { MIN_MEASURED, adAngleStats, chooseAdAngle, lastAdAngle, type AngleStat } from "@/server/creative/ad-results";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

const st = (angle: string, measured: number, score: number, postsN = measured): AngleStat => ({ angle, posts: postsN, measured, reactions: Math.round(score * measured), clicks: 0, score });
const all = (score: (a: string) => number, measured = MIN_MEASURED) => ["pain", "outcome", "curiosity", "howto", "identity", "myth", "beforeafter", "mistake"].map((a) => st(a, measured, score(a)));

describe("chooseAdAngle", () => {
  it("tries openings that have not been measured yet, in turn after the last one", () => {
    const stats = [st("pain", 2, 5), st("outcome", 2, 1), st("curiosity", 0, 0), st("howto", 0, 0), st("identity", 0, 0), st("myth", 0, 0), st("beforeafter", 0, 0), st("mistake", 0, 0)];
    expect(chooseAdAngle(stats, "curiosity", () => 0.9)).toMatchObject({ angle: "howto", mode: "try" });
    expect(chooseAdAngle(stats, "identity", () => 0.9)).toMatchObject({ angle: "myth", mode: "try" });
    expect(chooseAdAngle(stats, "mistake", () => 0.9)).toMatchObject({ angle: "curiosity", mode: "try" });
  });

  it("does not keep making an opening whose ads were posted but not measured yet", () => {
    const stats = all(() => 3);
    stats[2] = st("curiosity", 0, 0, 3);
    const c = chooseAdAngle(stats, "outcome", () => 0.9);
    expect(c.angle).not.toBe("curiosity");
  });

  it("uses the best opening once every opening has enough measured posts", () => {
    const c = chooseAdAngle(all((a) => (a === "identity" ? 9 : 2)), "identity", () => 0.9);
    expect(c).toMatchObject({ angle: "identity", mode: "best" });
    expect(c.reason).toContain("who it is for");
    expect(c.reason).toContain("9.0");
  });

  it("re-tests another opening one ad in five", () => {
    const c = chooseAdAngle(all((a) => (a === "identity" ? 9 : 2)), "pain", () => 0.1);
    expect(c.mode).toBe("explore");
    expect(c.angle).toBe("outcome");
  });

  it("rotates when nothing got any reaction", () => {
    expect(chooseAdAngle(all(() => 0), "howto", () => 0.9)).toMatchObject({ angle: "identity", mode: "rotate" });
    expect(chooseAdAngle(all(() => 0), "mistake", () => 0.9)).toMatchObject({ angle: "pain", mode: "rotate" });
  });
});

describe("adAngleStats", () => {
  it("scores published ad posts by opening from platform reactions and tracked clicks", async () => {
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id);
    const video = async (angle: string, template = "ad") =>
      (
        await db
          .insert(assets)
          .values({ organizationId: org.id, productId: product.id, kind: "video", mime: "video/mp4", sha256: `${angle}${template}`.padEnd(64, "0"), path: `x/${angle}.mp4`, spec: { template, angle } })
          .returning({ id: assets.id })
      )[0]!.id;
    const pain = await video("pain");
    const outcome = await video("outcome");
    const slides = await video("pain", "slideshow");
    const at = new Date();
    const post = async (vid: number, metrics: Record<string, number> | null, status: "published" | "scheduled" = "published") =>
      (
        await db
          .insert(posts)
          .values({ organizationId: org.id, productId: product.id, channel: "bluesky", body: `hello\n\n[[video:${vid}]]`, status, publishedAt: at, metrics, metricsAt: metrics ? at : null })
          .returning({ id: posts.id })
      )[0]!.id;
    const p1 = await post(pain, { likes: 3, reposts: 1 });
    await post(pain, { likes: 1 });
    await post(outcome, null); // published, not measured yet
    await post(outcome, { likes: 50 }, "scheduled"); // not published: ignored
    await post(slides, { likes: 99 }); // not an ad: ignored
    await db.insert(trackedLinks).values({ code: `c${p1}`, organizationId: org.id, productId: product.id, postId: p1, targetUrl: "https://example.org", clicks: 2 });

    const stats = await adAngleStats(db, org.id, product.id);
    const painStat = stats.find((s) => s.angle === "pain")!;
    expect(painStat).toMatchObject({ posts: 2, measured: 2, reactions: 5, clicks: 2 });
    expect(painStat.score).toBeCloseTo((5 + 2 * 2) / 2);
    expect(stats.find((s) => s.angle === "outcome")).toMatchObject({ posts: 1, measured: 0, score: 0 });
    expect(stats).toHaveLength(8);
    expect(await lastAdAngle(db, org.id, product.id)).toBe("outcome");
  });
});
