import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { aiCandidate, aiPrompt, bestNasaLink, gatherFootage, moreCandidatesFor, nasaPhotos, openverseLicence, openversePhotos, pixabayPhotos, type Candidate } from "@/server/shorts/footage";

vi.mock("server-only", () => ({}));
const runAI = vi.fn();
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => runAI(...a) }));
const { lookAtPictures } = await import("@/server/media/look");

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ov = (id: string, licence: string, title: string, over: Record<string, unknown> = {}) => ({ id, title, url: `https://live.staticflickr.com/${id}.jpg`, creator: "Sam", license: licence, license_version: "2.0", foreign_landing_url: `https://www.flickr.com/photos/${id}`, width: 2000, height: 1300, filetype: "jpg", source: "flickr", tags: [{ name: "stadium" }], ...over });

describe("more free picture sources", () => {
  it("takes Openverse photos only under CC0, public domain or CC BY, and only when they match the search", async () => {
    expect([openverseLicence("cc0", undefined), openverseLicence("pdm", undefined), openverseLicence("by", "4.0"), openverseLicence("by-sa", "4.0"), openverseLicence("by-nc", "2.0")]).toEqual(["CC0", "Public domain", "CC BY 4.0", null, null]);
    const urls: string[] = [];
    const fetcher = async (url: string) => {
      urls.push(url);
      return json({ results: [ov("a", "by", "Football stadium at night"), ov("b", "by-sa", "Stadium"), ov("c", "by", "My cat", { tags: [] }), ov("d", "cc0", "Stadium crowd", { filetype: "gif" }), ov("e", "cc0", "Stadium small", { width: 300 })] });
    };
    const list = await openversePhotos("football stadium crowd", fetcher);
    expect(list.map((c) => c.id)).toEqual(["openverse-a"]);
    expect(list[0]!.attribution).toBe("Photo by Sam, CC BY 2.0, via Openverse (flickr) (https://www.flickr.com/photos/a)");
    expect(list[0]!.url).toBe("https://api.openverse.org/v1/images/a/thumb/?full_size=true");
    expect(urls[0]).toContain("license=cc0,pdm,by");
    expect(urls[0]).toContain("mature=false");
  });

  it("reads Pixabay photos and NASA pictures", async () => {
    const pix = await pixabayPhotos("k", "city", async () => json({ hits: [{ id: 5, pageURL: "https://pixabay.com/p/5", user: "Lee", largeImageURL: "https://cdn.pixabay.com/5.jpg", imageWidth: 1280, imageHeight: 853 }, { id: 6, largeImageURL: "https://x/6.jpg", imageWidth: 400 }] }));
    expect(pix.map((c) => [c.id, c.attribution])).toEqual([["pixabay-p-5", "Photo by Lee on Pixabay (https://pixabay.com/p/5)"]]);

    expect(bestNasaLink([{ href: "https://x/a~orig.jpg", width: 5000 }, { href: "https://x/a~medium.jpg", width: 853, height: 1280 }, { href: "https://x/a~small.jpg", width: 426 }])?.href).toBe("https://x/a~medium.jpg");
    expect(bestNasaLink([{ href: "https://x/b~thumb.jpg" }])?.href).toBe("https://x/b~medium.jpg");
    const nasa = await nasaPhotos("rocket launch", async () =>
      json({ collection: { items: [{ data: [{ nasa_id: "R1", title: "Rocket launch at dawn", keywords: ["launch"] }], links: [{ href: "https://images-assets.nasa.gov/image/R1/R1~medium.jpg", render: "image", width: 1280, height: 853 }] }, { data: [{ nasa_id: "M1", title: "Mars rover selfie" }], links: [{ href: "https://x/M1~medium.jpg", width: 1280 }] }] } }),
    );
    expect(nasa.map((c) => c.id)).toEqual(["nasa-R1"]);
    expect(nasa[0]!.attribution).toContain("NASA (public domain)");
  });

  it("adds an AI illustration only with saved Cloudflare keys, never photo-real", async () => {
    const fetcher = async () => json({}, 404);
    expect((await moreCandidatesFor({ scene: "city at night", seconds: 3 }, { keys: {}, fetcher })).some((c) => c.source === "ai")).toBe(false);
    const more = await moreCandidatesFor({ scene: "city at night", seconds: 3 }, { keys: { imageGen: { account: "a", token: "t" } }, fetcher });
    expect(more.at(-1)).toMatchObject({ source: "ai", credit: "AI-generated image", illustrative: true });
    expect(aiCandidate({ scene: "city at night", seconds: 3 }).url).toBe("flux:city at night");
    expect(aiPrompt("city at night")).toMatch(/^Editorial illustration of city at night/);
  });
});

describe("the picture check", () => {
  it("swaps a shot that does not fit for the next candidate, searches wider sources when the first run out, and leaves out what never fits", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "judge-"));
    // Commons has one (wrong) photo per search; Openverse has a good one for "fireworks" only.
    const fetcher = async (url: string) => {
      if (url.startsWith("https://commons.wikimedia.org/")) {
        const q = decodeURIComponent(url.split("gsrsearch=")[1]!.split("&")[0]!);
        const t = q.split(" ")[0]!;
        return json({ query: { pages: [{ title: `File:${t} prop.jpg`, imageinfo: [{ thumburl: `https://upload.wikimedia.org/${t}.jpg`, width: 2000, height: 1500, mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC0" }, Artist: { value: "A" } } }] }] } });
      }
      if (url.startsWith("https://api.openverse.org/")) return json({ results: url.includes("fireworks") ? [ov("good", "cc0", "Fireworks over harbour", { tags: [{ name: "fireworks" }] })] : [] });
      return json({}, 404);
    };
    const download = async (c: Candidate, file: string) => fs.writeFile(file, c.id);
    const seen: string[][] = [];
    const judge = async (items: { index: number; shot: { file: string } }[]) => {
      const names = await Promise.all(items.map(async (it) => String(await fs.readFile(it.shot.file))));
      seen.push(names);
      return new Set(items.filter((_, k) => !names[k]!.includes("good")).map((it) => it.index));
    };
    const shots = await gatherFootage(
      [
        { scene: "fireworks harbour", seconds: 3, say: "Fireworks lit up the harbour." },
        { scene: "parliament building", seconds: 3, say: "Lawmakers met." },
      ],
      dir,
      { keys: {}, fetcher, download, judge },
    );
    expect(shots[0]).toMatchObject({ source: "openverse" });
    expect(shots[1]).toBeNull();
    expect(seen[0]).toHaveLength(2);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("searches the wider sources when none of the first candidates downloads", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wide-"));
    const fetcher = async (url: string) => {
      if (url.startsWith("https://commons.wikimedia.org/")) return json({ query: { pages: [{ title: "File:Harbour fireworks.jpg", imageinfo: [{ thumburl: "https://upload.wikimedia.org/h.jpg", width: 2000, height: 1500, mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC0" }, Artist: { value: "A" } } }] }] } });
      if (url.startsWith("https://api.openverse.org/")) return json({ results: [ov("w", "cc0", "Harbour fireworks", { tags: [{ name: "fireworks" }] })] });
      return json({}, 404);
    };
    const download = async (c: Candidate, file: string) => {
      if (c.source === "commons") throw new Error("HTTP 403");
      await fs.writeFile(file, c.id);
    };
    const [shot] = await gatherFootage([{ scene: "harbour fireworks", seconds: 3 }], dir, { keys: {}, fetcher, download });
    expect(shot).toMatchObject({ source: "openverse" });
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("asks a vision model about each picture and maps its verdicts back", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "look-"));
    // Two real 1x1 PNGs, so the frame grabber can read them.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const a = path.join(dir, "a.png");
    const b = path.join(dir, "b.png");
    await fs.writeFile(a, png);
    await fs.writeFile(b, png);
    runAI.mockResolvedValueOnce({ ok: true, data: { verdicts: [{ n: 1, fits: true, why: "" }, { n: 2, fits: false, why: "a cartoon, not a stadium" }] }, text: "", model: "m", provider: "p", costMicros: 7 });
    const r = await lookAtPictures({} as never, { organizationId: 1, agent: "content", story: "A big match" }, [
      { file: a, kind: "image", say: "Fans filled the stadium.", query: "stadium crowd" },
      { file: b, kind: "image", say: "The match began.", query: "football match" },
    ]);
    // ffmpeg may be missing on a test machine: then both frames are unreadable and both are left out.
    if (runAI.mock.calls.length) {
      expect([...r.rejected]).toEqual([1]);
      expect(r.costMicros).toBe(7);
      expect(r.notes[0]).toContain("cartoon");
      const call = runAI.mock.calls[0]![1];
      expect(call).toMatchObject({ purpose: "media.look", playbook: false });
      expect(call.images).toHaveLength(2);
      expect(call.prompt).toContain("Fans filled the stadium.");
    } else expect(r.rejected.size).toBe(2);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
