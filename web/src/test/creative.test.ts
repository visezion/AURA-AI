import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { assets, keywords, knowledge } from "@/db/schema";

const m = vi.hoisted(() => ({ runAI: vi.fn(), db: null as unknown }));
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => m.runAI(...a) }));
vi.mock("@/db", async (orig) => ({ ...(await orig<typeof import("@/db")>()), getDb: async () => m.db, getSystemDb: async () => m.db }));

import { generateVideo, runCreativeAssets } from "@/server/creative";
import { GET } from "@/app/media/[org]/[file]/route";
import { contrast, resolveBrand, checkBrandInput } from "@/server/creative/brand";
import { fallbackSlides, numbersIn, writeSlides } from "@/server/creative/copy";
import { renderOgImage } from "@/server/creative/og";
import { MEDIA_FILE_RE, assetFilePath, saveAsset, sha256Of } from "@/server/creative/storage";
import { barChartSvg, esc, flowSvg } from "@/server/creative/svg";
import { buildFfmpegArgs, ffmpegAvailable, planTiming, resetFfmpegCache, toVtt } from "@/server/creative/video";

let db: Db;
let close: () => Promise<void>;
let tmp: string;
const aiOff = { ok: false, reason: "not_configured", message: "No AI", costMicros: 0 };

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  m.db = db;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aura-creative-"));
  process.env.AURA_DATA_DIR = tmp;
});
afterAll(async () => {
  await close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  m.runAI.mockReset();
  m.runAI.mockResolvedValue(aiOff);
  process.env.AURA_FFMPEG = "aura-no-such-ffmpeg";
  resetFfmpegCache();
});

describe("storage", () => {
  const sha = "a".repeat(64);
  it("accepts only <sha256>.<ext> names inside the org folder", () => {
    expect(assetFilePath(3, `${sha}.png`)).toBe(path.join(tmp, "assets", "3", `${sha}.png`));
    for (const bad of ["../x.png", `../${sha}.png`, `${sha}.exe`, `${sha}.png/..`, "a.png", `${sha}.PNG`, `${sha}/../${sha}.png`, `${sha}.png\0`]) {
      expect(() => assetFilePath(3, bad)).toThrow();
    }
    expect(() => assetFilePath(-1, `${sha}.png`)).toThrow();
    expect(() => assetFilePath(1.5, `${sha}.png`)).toThrow();
  });
  it("keeps organizations apart", async () => {
    const a = await makeOrg(db);
    const b = await makeOrg(db);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const { asset } = await saveAsset(db, { organizationId: a.id, productId: null, kind: "banner", title: "t", ext: "png", bytes, spec: {} });
    expect(asset.sha256).toBe(sha256Of(bytes));
    expect(fs.existsSync(assetFilePath(a.id, asset.path))).toBe(true);
    expect(fs.existsSync(assetFilePath(b.id, asset.path))).toBe(false);
    const res = await GET(new Request("http://x"), { params: Promise.resolve({ org: String(b.id), file: asset.path }) });
    expect(res.status).toBe(404);
  });
});

describe("media route", () => {
  it("serves ready assets with safe headers, 404 otherwise", async () => {
    const o = await makeOrg(db);
    const { asset } = await saveAsset(db, { organizationId: o.id, productId: null, kind: "banner", title: "t", ext: "svg", bytes: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), spec: {} });
    const get = (org: string, file: string, headers: Record<string, string> = {}) => GET(new Request("http://x", { headers }), { params: Promise.resolve({ org, file }) });
    const ok = await get(String(o.id), asset.path);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/svg+xml");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ok.headers.get("cache-control")).toContain("immutable");
    expect((await get(String(o.id), asset.path, { range: "bytes=0-3" })).status).toBe(206);
    expect((await get(String(o.id), "../../etc/passwd")).status).toBe(404);
    expect((await get("1/../2", asset.path)).status).toBe(404);
    expect((await get(String(o.id), `${"b".repeat(64)}.png`)).status).toBe(404);
    await db.update(assets).set({ status: "archived" }).where(eq(assets.id, asset.id));
    expect((await get(String(o.id), asset.path)).status).toBe(404);
    expect(MEDIA_FILE_RE.test(asset.path)).toBe(true);
  });
});

describe("svg and brand", () => {
  it("escapes text", () => {
    expect(esc(`<script>"x" & 'y'</script>`)).toBe("&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;");
    const svg = barChartSvg([{ label: `</text><script>alert(1)</script>`, value: 5 }], resolveBrand(null), { title: `A"B`, productName: "<b>P</b>" });
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("Observed signals, not search volume");
    expect(flowSvg(["one <i>", "two"], resolveBrand(null), { title: "t", productName: "p" })).not.toContain("<i>");
  });
  it("fallback palette and brand input keep readable contrast", () => {
    const b = resolveBrand({ accent: "#ffff00", background: "#ffffff" });
    expect(contrast(b.accent, b.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(b.text, b.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(b.onPrimary, b.primary)).toBeGreaterThanOrEqual(4.5);
    expect(checkBrandInput({ primary: "#000000", accent: "#ffff00", background: "#ffffff", font: "sans" })).toMatch(/contrast/);
    expect(checkBrandInput({ primary: "#000000", accent: "#000000", background: "#ffffff", font: "sans" })).toBeNull();
  });
});

describe("templates", () => {
  it("refuses a stat without a source or a number", () => {
    const base = { template: "stat" as const, aspect: "og" as const, productName: "P" };
    expect(() => renderOgImage({ ...base, stat: { value: "7,941", label: "views", source: "" } })).toThrow(/source/);
    expect(() => renderOgImage({ ...base, stat: { value: "many", label: "views", source: "so" } })).toThrow(/real number/);
    expect(() => renderOgImage({ ...base })).toThrow();
  });
  it("renders a PNG", async () => {
    const res = renderOgImage({ template: "stat", aspect: "og", productName: "P", stat: { value: "7,941", label: "Stack Overflow views on this question", source: "stackoverflow.com" } });
    const buf = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(buf.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  }, 30_000);
});

describe("captions", () => {
  it("never keeps numbers that are not in the facts", async () => {
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id, { name: "Acme", tagline: "Plan faster", description: "Acme plans your week. Trusted setup in 5 minutes." });
    const slides = (n: string) => ({ ok: true, data: { slides: [1, 2, 3, 4].map((i) => ({ headline: `Head ${"abcd"[i - 1]}`, caption: `Caption ${"abcd"[i - 1]} ${i === 2 ? n : ""}` })) }, text: "", model: "m", provider: "p", costMicros: 3 });
    m.runAI.mockResolvedValueOnce(slides("used by 10,000 teams"));
    const bad = await writeSlides(db, { organizationId: org.id, product, features: [] });
    expect(bad.slides).toEqual(fallbackSlides(product, []));
    expect(bad.note).toMatch(/numbers/);
    m.runAI.mockResolvedValueOnce(slides("in 5 minutes"));
    const good = await writeSlides(db, { organizationId: org.id, product, features: [] });
    expect(good.slides[1]!.caption).toContain("5 minutes");
    const all = fallbackSlides(product, []).map((s) => s.caption).join(" ");
    for (const n of numbersIn(all)) expect(`${product.description} ${product.tagline}`).toContain(n);
    m.runAI.mockResolvedValueOnce(aiOff);
    expect((await writeSlides(db, { organizationId: org.id, product, features: [] })).usedAi).toBe(false);
    expect(fallbackSlides(product, []).length).toBeGreaterThanOrEqual(4);
  });
});

describe("video", () => {
  it("reports FFmpeg missing clearly and creates nothing", async () => {
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id, {});
    expect(await ffmpegAvailable()).toBe(false);
    const r = await generateVideo(db, org.id, product, {});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/FFmpeg not available/);
    expect(await db.select().from(assets).where(eq(assets.organizationId, org.id))).toHaveLength(0);
  });
  it("builds an args array (no shell) and subtitles", () => {
    const t = planTiming(["a caption", "another caption", "third", "fourth"]);
    expect(t.totalS).toBeGreaterThanOrEqual(15);
    expect(t.totalS).toBeLessThanOrEqual(40);
    const args = buildFfmpegArgs(["/t/0.png", "/t/1.png", "/t/2.png", "/t/3.png"], "/t/out.mp4", t);
    expect(Array.isArray(args)).toBe(true);
    expect(args).toContain("libx264");
    expect(args[args.indexOf("-pix_fmt") + 1]).toBe("yuv420p");
    expect(args.filter((a) => a === "-i")).toHaveLength(4);
    expect(args.find((a) => a.includes("xfade"))!.match(/xfade/g)).toHaveLength(3);
    expect(args.join(" ")).not.toMatch(/[;&|]\s*(rm|del)\b/);
    expect(toVtt(t.cues).startsWith("WEBVTT")).toBe(true);
    expect(toVtt([{ start: 0, end: 1, text: "a --> b" }])).not.toContain("a -->");
  });
  it.runIf(process.env.RUN_FFMPEG === "1")("renders one real video", async () => {
    delete process.env.AURA_FFMPEG;
    resetFfmpegCache();
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id, { name: "Acme", tagline: "Plan faster", description: "Acme plans your week. It keeps your team in sync." });
    const r = await generateVideo(db, org.id, product, { format: "1:1" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(fs.statSync(assetFilePath(org.id, r.video.path)).size).toBeGreaterThan(1000);
      expect(r.subtitles).toHaveLength(2);
      console.log("ffmpeg video", r.video.sizeBytes, "bytes", r.video.durationMs, "ms");
    }
  }, 120_000);
});

describe("kit", () => {
  it("is blocked by policy, then creates assets once and skips duplicates", async () => {
    const low = await makeOrg(db, { autonomyLevel: 1 });
    const lp = await makeProduct(db, low.id, { name: "Low" });
    const blocked = await runCreativeAssets(db, { organizationId: low.id, productId: lp.id });
    expect(blocked.blocked).toBeTruthy();
    expect(blocked.created).toBe(0);

    const org = await makeOrg(db, { autonomyLevel: 3 });
    const product = await makeProduct(db, org.id, { name: "Acme", tagline: "Plan faster", description: "Acme plans your week." });
    for (const t of ["Plans weekly", "Syncs teams", "Exports reports"]) {
      await db.insert(knowledge).values({ organizationId: org.id, productId: product.id, kind: "fact", title: t, status: "verified" });
    }
    await db.insert(keywords).values({ organizationId: org.id, productId: product.id, keyword: "weekly planner", signals: { questions: 12, views: 7941 } });
    const first = await runCreativeAssets(db, { organizationId: org.id, productId: product.id });
    expect(first.blocked).toBeUndefined();
    expect(first.created).toBe(6);
    const second = await runCreativeAssets(db, { organizationId: org.id, productId: product.id });
    expect(second.created).toBe(0);
    const rows = await db.select().from(assets).where(eq(assets.organizationId, org.id));
    expect(rows.filter((r) => r.kind === "og_image")).toHaveLength(1);
    expect(rows.some((r) => r.mime === "image/svg+xml")).toBe(true);
  }, 90_000);
});
