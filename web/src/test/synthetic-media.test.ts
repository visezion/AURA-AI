import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isSynthetic } from "@/server/connectors/media";
import { gatherFootage, type Candidate } from "@/server/shorts/footage";

vi.mock("server-only", () => ({}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("AI-made pictures in videos (free, no paid video)", () => {
  it("marks assets with AI pictures as synthetic", () => {
    expect(isSynthetic({ spec: { aiGenerated: true } })).toBe(true);
    expect(isSynthetic({ spec: { generator: "kokoro+ffmpeg+footage" } })).toBe(false);
    expect(isSynthetic({ spec: {} })).toBe(false);
  });

  it("uses a real photo where one fits and an AI still only where nothing real does", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aistill-"));
    const fetcher = async (url: string) => {
      if (url.startsWith("https://commons.wikimedia.org/") && url.includes("harbour"))
        return json({ query: { pages: [{ title: "File:Harbour at dawn.jpg", imageinfo: [{ thumburl: "https://upload.wikimedia.org/h.jpg", width: 2000, height: 1500, mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC0" }, Artist: { value: "A" } } }] }] } });
      return json({}, 404);
    };
    const download = async (c: Candidate, file: string) => fs.writeFile(file, c.id);
    const wants = [
      { scene: "harbour at dawn", seconds: 3, subject: "Sydney Harbour" },
      { scene: "empty office desk", seconds: 3 },
    ];
    const shots = await gatherFootage(wants, dir, { keys: { imageGen: { account: "a".repeat(32), token: "t" } }, fetcher, download, retryMs: 0 });
    expect(shots.map((s) => s?.source)).toEqual(["commons", "ai"]);
    expect(shots[1]).toMatchObject({ kind: "image", illustrative: true });
    expect(shots.some((s) => s?.kind === "video" && s.source === "ai")).toBe(false);

    // Without the Cloudflare keys there is no AI still: the renderer borrows a neighbouring shot instead.
    const none = await gatherFootage(wants, dir, { keys: {}, fetcher, download, retryMs: 0 });
    expect(none.map((s) => s?.source ?? null)).toEqual(["commons", null]);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
