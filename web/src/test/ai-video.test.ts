import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db";
import { aiUsage } from "@/db/schema";
import { aiClipMaker, aiVideoFirst, aiVideoModeOf, aiVideoPrompt, aiVideoProblem, aiVideoSpentToday, clipCostMicros, explainClipError, clipSeconds, generateClip } from "@/server/media/ai-video";
import { gatherFootage, type Candidate } from "@/server/shorts/footage";
import { isSynthetic } from "@/server/connectors/media";
import { createTestDb, makeOrg } from "./db";

vi.mock("server-only", () => ({}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const KEYS = { account: "a".repeat(32), token: "t" };
const CLIP = new Uint8Array(20_000).fill(7);

describe("AI video clips", () => {
  it("chooses the hook and two other sentences (one clip per sentence, none for a named subject) or every shot", () => {
    const wants = [
      { scene: "city at night" },
      { scene: "city at night" },
      { scene: "parliament", subject: "UK Parliament" },
      { scene: "crowd cheering" },
      { scene: "crowd cheering" },
      { scene: "sunrise harbour" },
      { scene: "rain street" },
    ];
    expect([...aiVideoFirst("key", wants)]).toEqual([0, 3, 5]);
    expect(aiVideoFirst("all", wants).size).toBe(7);
    expect(aiVideoFirst("fallback", wants).size).toBe(0);
    expect(aiVideoFirst("off", wants).size).toBe(0);
    expect(aiVideoModeOf({})).toBe("key");
    expect(aiVideoModeOf({ aiVideo: "off" })).toBe("off");
  });

  it("asks for short clips of the scene only, never real people or a news look, and prices them", () => {
    expect([clipSeconds(0.4), clipSeconds(3.2), clipSeconds(30)]).toEqual([2, 4, 10]);
    expect(clipCostMicros(5)).toBe(100_000);
    const p = aiVideoPrompt("stadium crowd at night");
    expect(p).toContain("stadium crowd at night");
    expect(p).toMatch(/no recognisable real people/);
    expect(p).toMatch(/no text/);
  });

  it("calls the model in 9:16 720p and downloads the clip from the link it returns", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetcher = async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      return json({ result: { state: "Completed", video: "https://examples.aig.cloudflare.com/x.mp4" }, success: true });
    };
    const r = await generateClip(KEYS, "p", 4, { fetcher, download: async (u) => (u.endsWith("x.mp4") ? CLIP : new Uint8Array()) });
    expect(r.ok).toBe(true);
    expect(calls[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${KEYS.account}/ai/run`);
    expect(calls[0]!.body).toMatchObject({ model: "pruna/p-video", input: { prompt: "p", duration: 4, resolution: "720p", aspect_ratio: "9:16", save_audio: false } });
    const refused = await generateClip(KEYS, "p", 4, { fetcher: async () => json({ errors: [{ message: "Billing required" }] }, 402) });
    expect(refused).toEqual({ ok: false, error: "Cloudflare answered 402: Billing required" });
    const empty = await generateClip(KEYS, "p", 4, { fetcher: async () => json({ result: { state: "Queued" } }) });
    expect(empty.ok).toBe(false);
  });

  it("marks assets with AI pictures or footage as synthetic", () => {
    expect(isSynthetic({ spec: { aiVideo: true } })).toBe(true);
    expect(isSynthetic({ spec: { aiGenerated: true } })).toBe(true);
    expect(isSynthetic({ spec: { generator: "kokoro+ffmpeg+footage" } })).toBe(false);
  });
});

describe("AI clips in a video", () => {
  let db: Db;
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ db, close } = await createTestDb());
  });
  afterAll(async () => close());

  it("records every clip, never passes the daily cap, and stops asking after the service refuses twice", async () => {
    const org = await makeOrg(db, {});
    const fetcher = async () => json({ result: { video: "https://examples.aig.cloudflare.com/x.mp4" } });
    const notes: string[] = [];
    // $0.20 a day: two 5-second clips ($0.10 each), not a third.
    const make = aiClipMaker(db, { organizationId: org.id, keys: KEYS, capMicros: 200_000, fetcher, download: async () => CLIP, notes });
    expect(await make("a", 5)).not.toBeNull();
    expect(await make("b", 5)).not.toBeNull();
    expect(await make("c", 5)).toBeNull();
    expect(await aiVideoSpentToday(db, org.id)).toBe(200_000);
    expect(notes.join(" ")).toMatch(/limit of \$0\.20 is reached/);

    const org2 = await makeOrg(db, {});
    let asked = 0;
    const refusing = aiClipMaker(db, { organizationId: org2.id, keys: KEYS, capMicros: 10_000_000, fetcher: async () => (asked++, json({ errors: [{ message: "no access" }] }, 403)), download: async () => CLIP });
    for (let i = 0; i < 4; i++) await refusing("x", 4);
    expect(asked).toBe(2);
    const rows = (await db.select().from(aiUsage)).filter((r) => r.organizationId === org2.id);
    expect(rows.map((r) => [r.status, r.costMicros, r.purpose])).toEqual([
      ["error", 0, "media.ai_video"],
      ["error", 0, "media.ai_video"],
    ]);
  });

  it("tells the owner in plain words why clips fail (missing Cloudflare credits first) and nothing once one works", async () => {
    expect(await aiVideoProblem(db, (await makeOrg(db, {})).id)).toBeNull();
    const org = await makeOrg(db, {});
    const broke = aiClipMaker(db, { organizationId: org.id, keys: KEYS, capMicros: 10_000_000, fetcher: async () => json({ errors: [{ message: "Insufficient unified billing credits." }] }, 402), download: async () => CLIP });
    await broke("x", 3);
    expect(await aiVideoProblem(db, org.id)).toMatch(/prepaid credits.*AI Gateway/);
    const fine = aiClipMaker(db, { organizationId: org.id, keys: KEYS, capMicros: 10_000_000, fetcher: async () => json({ result: { video: "https://examples.aig.cloudflare.com/x.mp4" } }), download: async () => CLIP });
    await fine("y", 3);
    expect(await aiVideoProblem(db, org.id)).toBeNull();
    expect(explainClipError("Cloudflare answered 403: no access")).toMatch(/new Workers AI token/);
    expect(explainClipError("download failed (timeout)")).toMatch(/real footage/);
  });

  it("puts an AI clip first on the chosen sentences and uses one where nothing real fits", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aivid-"));
    const made: string[] = [];
    const make = async (scene: string) => (made.push(scene), CLIP);
    const fetcher = async (url: string) => {
      if (url.startsWith("https://commons.wikimedia.org/") && url.includes("harbour"))
        return json({ query: { pages: [{ title: "File:Harbour at dawn.jpg", imageinfo: [{ thumburl: "https://upload.wikimedia.org/h.jpg", width: 2000, height: 1500, mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC0" }, Artist: { value: "A" } } }] }] } });
      return json({}, 404);
    };
    const download = async (c: Candidate, file: string) => fs.writeFile(file, c.id);
    const wants = [
      { scene: "city skyline night", seconds: 3 },
      { scene: "harbour at dawn", seconds: 3, subject: "Sydney Harbour" },
      { scene: "empty office desk", seconds: 3 },
    ];
    const key = await gatherFootage(wants, dir, { keys: {}, fetcher, download, aiVideo: { mode: "key", make } });
    expect(key.map((s) => s?.source)).toEqual(["aivideo", "commons", "aivideo"]);
    expect(key[0]).toMatchObject({ kind: "video", credit: "AI-generated video", illustrative: true, duration: 3 });

    made.length = 0;
    const fb = await gatherFootage(wants, dir, { keys: {}, fetcher, download, aiVideo: { mode: "fallback", make } });
    // Only the sentences with nothing real get a clip.
    expect(fb.map((s) => s?.source)).toEqual(["aivideo", "commons", "aivideo"]);
    expect(made).toEqual(["city skyline night", "empty office desk"]);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
