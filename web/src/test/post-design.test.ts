import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { assets, organizations } from "@/db/schema";
import { encryptSecret } from "@/server/crypto";
import { saveAsset } from "@/server/creative/storage";
import { fallbackBrief, settleBrief, withoutImage, type DesignBrief } from "@/server/creative/design";
import { markWords, markerOn, paletteColours, shade } from "@/server/creative/poster";
import { resolveBrand, contrast } from "@/server/creative/brand";
import { aiBackdrop, creditOf, imageGenKeysOf, photoBackdrop } from "@/server/creative/backdrop";
import { createTestDb, makeOrg, makeProduct } from "./db";

vi.mock("server-only", () => ({}));
const runAI = vi.fn();
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => runAI(...a) }));
const { pickPostImage } = await import("@/server/creative/post-media");
const { DESIGNS_PER_DAY, postIdea } = await import("@/server/creative/post-design");

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const brief = (over: Partial<DesignBrief> = {}): DesignBrief => ({ layout: "photo", palette: "dark", kicker: "tip", headline: "Post every day without lifting a finger", highlight: "every day", sub: "Plans, writes and publishes your posts.", points: [], cta: "see how", scene: "desk, laptop!", art: "A calm desk at sunrise", ...over });

describe("design briefs", () => {
  it("keeps a good brief, tidied", () => {
    const b = settleBrief(brief(), { source: "post", fallbackHeadline: "Aura" });
    expect(b).toMatchObject({ layout: "photo", kicker: "TIP", highlight: "every day", cta: "See how", scene: "desk laptop" });
    expect(b.headline.split(" ").length).toBeLessThanOrEqual(7);
  });

  it("drops numbers that are not in the post or facts, and highlights that are not in the hook", () => {
    const b = settleBrief(brief({ headline: "Save 40 hours a week", sub: "Join 10,000 teams", highlight: "magic", kicker: "3 tips" }), { source: "the post says nothing numeric", fallbackHeadline: "Plan your week" });
    expect(b.headline).toBe("Plan your week");
    expect(b.sub).toBe("");
    expect(b.kicker).toBe("");
    expect(b.highlight).toBe("");
    const ok = settleBrief(brief({ headline: "Save 40 hours a week", highlight: "40 hours" }), { source: "Teams save 40 hours", fallbackHeadline: "x" });
    expect(ok).toMatchObject({ headline: "Save 40 hours a week", highlight: "40 hours" });
  });

  it("varies the layout and only lists with three real points", () => {
    const b = settleBrief(brief({ layout: "photo" }), { source: "", fallbackHeadline: "x", avoid: ["photo", "split"], random: () => 0 });
    expect(["photo", "split"]).not.toContain(b.layout);
    expect(settleBrief(brief({ layout: "list", points: ["One", "Two"] }), { source: "", fallbackHeadline: "x" }).layout).toBe("photo");
    expect(settleBrief(brief({ layout: "list", points: ["One", "Two", "Three"] }), { source: "", fallbackHeadline: "x" })).toMatchObject({ layout: "list", points: ["One", "Two", "Three"] });
    expect(settleBrief(brief({ cta: "Buy now!!" }), { source: "", fallbackHeadline: "x" }).cta).toBe("Learn more");
  });

  it("falls back to the product's own words without AI", () => {
    const b = fallbackBrief({ name: "Aura", tagline: "Marketing that runs itself" }, ["bold"], () => 0);
    expect(b).toMatchObject({ headline: "Marketing that runs itself", layout: "neon", scene: "", art: "" });
    expect(withoutImage("photo", ["bold"], () => 0)).toBe("neon");
    expect(withoutImage("magazine", [], () => 0)).toBe("magazine");
    expect(postIdea("Hello https://x.y/z world\n\n[[image:4]]")).toBe("Hello world");
  });
});

describe("poster colours and type", () => {
  it("groups the highlight into one run", () => {
    expect(markWords("Post every day, always", "every day,")).toEqual([
      { text: "Post", lit: false },
      { text: "every day,", lit: true },
      { text: "always", lit: false },
    ]);
    expect(markWords("Plain hook", "")).toEqual([
      { text: "Plain", lit: false },
      { text: "hook", lit: false },
    ]);
  });

  it("always picks readable colours", () => {
    for (const primary of ["#ffffff", "#000000", "#4f46e5", "#facc15", "#0f766e"]) {
      const b = resolveBrand({ primary, accent: primary, background: "#f8fafc" });
      for (const p of ["brand", "dark", "light", "vivid"] as const) {
        const c = paletteColours(p, b);
        expect(contrast(c.ink, c.bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(c.onMarker, c.marker)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(c.marker, c.bg)).toBeGreaterThanOrEqual(2.4);
      }
    }
    expect(shade("#808080", -1)).toBe("#000000");
    expect(shade("#808080", 1)).toBe("#ffffff");
    expect(markerOn("#0b0d12", { primary: "#111111", accent: "#111111" })).toBe("#facc15");
  });
});

describe("backgrounds", () => {
  it("asks Cloudflare Workers AI for a picture without words and accepts only real images", async () => {
    const calls: { url: string; body: string }[] = [];
    const ok = async (url: string, init?: RequestInit) => {
      calls.push({ url, body: String(init?.body) });
      return new Response(JSON.stringify({ result: { image: Buffer.from(PNG).toString("base64") }, success: true }), { status: 200 });
    };
    const bg = await aiBackdrop({ account: "a".repeat(32), token: "t" }, "A calm desk.", { fetcher: ok });
    expect(bg).toMatchObject({ ai: true });
    expect(bg!.src.startsWith("data:image/png;base64,")).toBe(true);
    expect(calls[0]!.url).toContain("/accounts/aaaaaaaa");
    expect(calls[0]!.url).toContain("flux-1-schnell");
    expect(Object.keys(JSON.parse(calls[0]!.body)).sort()).toEqual(["prompt", "steps"]);
    expect(JSON.parse(calls[0]!.body).prompt).toMatch(/A calm desk\. .*no text/);
    const junk = async () => new Response(JSON.stringify({ result: { image: Buffer.from("hello").toString("base64") } }), { status: 200 });
    expect(await aiBackdrop({ account: "a", token: "t" }, "x", { fetcher: junk })).toBeNull();
    expect(await aiBackdrop({ account: "a", token: "t" }, "x", { fetcher: async () => new Response("no", { status: 403 }) })).toBeNull();
  });

  it("finds a licensed photo and credits it without the web address", async () => {
    const page = { title: "File:Desk with laptop.jpg", imageinfo: [{ thumburl: "https://upload.wikimedia.org/x.jpg", width: 1600, height: 1000, mime: "image/jpeg", descriptionurl: "https://commons.wikimedia.org/wiki/File:Desk", extmetadata: { LicenseShortName: { value: "CC BY 4.0" }, Artist: { value: "Jane Doe" } } }] };
    const fetcher = async () => new Response(JSON.stringify({ query: { pages: [page] } }), { status: 200 });
    const bg = await photoBackdrop("desk laptop", { fetcher, download: async () => ({ bytes: PNG, type: "image/png" }) });
    expect(bg?.credit).toBe("Photo by Jane Doe, CC BY 4.0, via Wikimedia Commons");
    expect(await photoBackdrop("", { fetcher })).toBeNull();
    expect(creditOf({ attribution: "Photo by A on Pexels (https://www.pexels.com/photo/1" })).toBe("Photo by A on Pexels");
  });
});

describe("pickPostImage with the post's text", () => {
  let db: Db;
  let close: () => Promise<void>;
  let dir: string;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aura-design-"));
    process.env.AURA_STORAGE_DIR = dir;
    ({ db, close } = await createTestDb());
  });
  afterAll(async () => {
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("designs a new picture for each post from an AI brief, then reuses once the daily allowance is used", async () => {
    const org = await makeOrg(db, { autonomyLevel: 5 });
    const p = await makeProduct(db, org.id, { tagline: "Plan your week" });
    runAI.mockResolvedValue({ ok: true, data: brief({ layout: "bold", palette: "vivid", scene: "" }), text: "", model: "m", provider: "p", costMicros: 5 });
    const r = await pickPostImage(db, org, p, { text: "Stop scheduling posts by hand. Aura does it every day." });
    expect(r.media?.generated).toBe(true);
    const [a] = await db.select().from(assets).where(eq(assets.id, r.media!.assetId));
    expect(a).toMatchObject({ kind: "social_image", width: 1080, height: 1080, mime: "image/png" });
    expect(a!.spec).toMatchObject({ generator: "poster", brief: { layout: "bold", headline: "Post every day without lifting a finger" }, backdrop: { from: "none" }, aiGenerated: false });
    expect(runAI.mock.calls[0]![1]).toMatchObject({ purpose: "creative.design", agent: "creative" });
    expect(String(runAI.mock.calls[0]![1].prompt)).toContain("Stop scheduling posts by hand");

    // The next brief may not use the same layout twice in a row.
    const r2 = await pickPostImage(db, org, p, { text: "Another post" });
    const [b] = await db.select().from(assets).where(eq(assets.id, r2.media!.assetId));
    expect((b!.spec as { brief: { layout: string } }).brief.layout).not.toBe("bold");

    // Fill the rest of today's allowance with stored designs (rendering each one would make the test slow).
    for (let i = 2; i < DESIGNS_PER_DAY; i++) {
      await saveAsset(db, { organizationId: org.id, productId: p.id, kind: "social_image", title: `Design ${i}`, ext: "png", bytes: new Uint8Array([...PNG, i]), width: 1080, height: 1080, spec: { generator: "poster", brief: { layout: "bold" } } });
    }
    const reused = await pickPostImage(db, org, p, { text: "One more" });
    expect(reused.media?.generated).toBe(false);
    expect(reused.note).toMatch(/already designed/);
  });

  it("uses an AI-made background with saved Cloudflare keys and marks it", async () => {
    const org = await makeOrg(db, { autonomyLevel: 5 });
    await db.update(organizations).set({ newsShorts: { footage: { cfAccount: encryptSecret("b".repeat(32)), cfToken: encryptSecret("tok") } } }).where(eq(organizations.id, org.id));
    const [fresh] = await db.select().from(organizations).where(eq(organizations.id, org.id));
    expect(imageGenKeysOf(fresh!.newsShorts)).toEqual({ account: "b".repeat(32), token: "tok" });
    const p = await makeProduct(db, org.id);
    runAI.mockResolvedValue({ ok: true, data: brief({ layout: "photo" }), text: "", model: "m", provider: "p", costMicros: 5 });
    // A real 1x1 PNG, so the renderer can draw it.
    const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ result: { image: pixel } }), { status: 200 })));
    try {
      const r = await pickPostImage(db, fresh!, p, { text: "A post" });
      const [a] = await db.select().from(assets).where(eq(assets.id, r.media!.assetId));
      expect(a!.spec).toMatchObject({ backdrop: { from: "ai", ai: true }, aiGenerated: true, brief: { layout: "photo" } });
      expect(r.note).toMatch(/AI-made background/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
