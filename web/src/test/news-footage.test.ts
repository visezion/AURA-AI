import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { encryptSecret } from "@/server/crypto";
import {
  bestCommonsVideo,
  bestPexelsFile,
  candidatesFor,
  commonsFileName,
  commonsLicenceOk,
  footageCredits,
  gatherFootage,
  type Candidate,
} from "@/server/shorts/footage";
import { buildFootageArgs, sceneArgs, sceneSpans } from "@/server/shorts/render";
import { NEWS_CREDITS_HEADING, footageKeysOf, newsPostText, shotWants } from "@/server/shorts";
import type { NewsScript, PickedStory } from "@/server/shorts/script";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake web: Pexels, Pixabay, Wikipedia and Commons answers by address. */
function fakeWeb(routes: { pexelsVideos?: unknown[]; pexelsPhotos?: unknown[]; pixabay?: unknown[]; wiki?: Record<string, unknown>; commons?: Record<string, unknown[]>; busyOnce?: boolean }) {
  const calls: string[] = [];
  let busy = routes.busyOnce ?? false;
  const fetcher = async (url: string) => {
    calls.push(url);
    if (url.startsWith("https://api.pexels.com/videos/")) return json({ videos: routes.pexelsVideos ?? [] });
    if (url.startsWith("https://api.pexels.com/v1/")) return json({ photos: routes.pexelsPhotos ?? [] });
    if (url.startsWith("https://pixabay.com/api/videos/")) return json({ hits: routes.pixabay ?? [] });
    if (url.startsWith("https://en.wikipedia.org/api/rest_v1/page/summary/")) {
      const page = decodeURIComponent(url.split("/summary/")[1]!.split("?")[0]!);
      return routes.wiki?.[page] ? json(routes.wiki[page]) : json({ type: "https://mediawiki.org/wiki/HyperSwitch/errors/not_found" }, 404);
    }
    if (url.startsWith("https://commons.wikimedia.org/")) {
      if (url.includes("generator=search") && busy) {
        busy = false;
        return json({ error: { code: "cirrussearch-too-busy-error" } });
      }
      const key = url.includes("titles=") ? decodeURIComponent(url.split("titles=")[1]!) : decodeURIComponent(url.split("gsrsearch=")[1]!.split("&")[0]!);
      return json({ query: { pages: routes.commons?.[key] ?? [] } });
    }
    return json({}, 404);
  };
  return { fetcher, calls };
}

const commonsPage = (title: string, licence: string, over: Record<string, unknown> = {}) => ({
  title: `File:${title}`,
  imageinfo: [{ thumburl: `https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/${title}/1600px-${title}`, width: 3000, height: 2000, mime: "image/jpeg", descriptionurl: `https://commons.wikimedia.org/wiki/File:${title}`, extmetadata: { LicenseShortName: { value: licence }, Artist: { value: '<a href="x">Jane Doe</a>' } }, ...over }],
});
const pexelsVideo = (id: number, duration: number) => ({ id, duration, url: `https://www.pexels.com/video/${id}/`, user: { name: "Ann" }, video_files: [{ file_type: "video/mp4", width: 1080, height: 1920, link: `https://videos.pexels.com/${id}.mp4` }] });

describe("footage sources", () => {
  it("picks the Pexels file closest to a vertical 1080x1920", () => {
    const f = bestPexelsFile([
      { file_type: "video/mp4", width: 3840, height: 2160, link: "4k" },
      { file_type: "video/mp4", width: 1920, height: 1080, link: "land" },
      { file_type: "video/mp4", width: 720, height: 1280, link: "small-portrait" },
      { file_type: "video/mp4", width: 1080, height: 1920, link: "portrait" },
      { file_type: "video/mp4", width: 2160, height: 4096, link: "too-big" },
    ]);
    expect(f?.link).toBe("portrait");
    expect(bestPexelsFile([{ file_type: "video/mp4", width: 640, height: 360, link: "tiny" }])).toBeNull();
  });

  it("accepts only licences that allow use in a video without share-alike or non-commercial terms", () => {
    for (const ok of ["CC0", "Public domain", "CC BY 4.0", "CC BY 2.0", "PD-USGov"]) expect(commonsLicenceOk(ok)).toBe(true);
    for (const no of ["CC BY-SA 4.0", "CC BY-NC 2.0", "CC BY-ND 3.0", "Fair use", "", "GFDL"]) expect(commonsLicenceOk(no)).toBe(false);
  });

  it("reads Commons file names from original and thumbnail addresses, never from Wikipedia's own non-free uploads", () => {
    expect(commonsFileName("https://upload.wikimedia.org/wikipedia/commons/3/38/Sydney_opera_house_side_view.jpg?utm_source=x")).toBe("Sydney_opera_house_side_view.jpg");
    expect(commonsFileName("https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a1/H%C3%B4pital_Laennec.jpg/3840px-H%C3%B4pital_Laennec.jpg")).toBe("Hôpital_Laennec.jpg");
    expect(commonsFileName("https://upload.wikimedia.org/wikipedia/en/1/12/Logo.png")).toBeNull();
  });

  it("shows the subject's Wikipedia photo first, then stock video (long enough clips first), and checks the photo's licence", async () => {
    const { fetcher } = fakeWeb({
      wiki: { Sydney_Harbour_Bridge: { type: "standard", originalimage: { source: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Bridge.jpg" } } },
      commons: { "File:Bridge.jpg": [commonsPage("Bridge.jpg", "CC0")] },
      pexelsVideos: [pexelsVideo(1, 3), pexelsVideo(2, 20)],
      pixabay: [{ id: 9, user: "Bob", pageURL: "https://pixabay.com/videos/9", duration: 15, videos: { large: { url: "https://cdn.pixabay.com/9.mp4", width: 1920, height: 1080, size: 1000 } } }],
    });
    const list = await candidatesFor({ scene: "bridge at night", subject: "Sydney Harbour Bridge", seconds: 6 }, { keys: { pexels: "k", pixabay: "p" }, fetcher });
    expect(list.map((c) => c.id)).toEqual(["commons-File:Bridge.jpg", "pexels-v-2", "pixabay-v-9", "pexels-v-1"]);
    expect(list[0]).toMatchObject({ kind: "image", illustrative: false, landscape: true, credit: "Photo: Jane Doe · Wikimedia Commons · CC0" });
    expect(list[1]).toMatchObject({ kind: "video", illustrative: true, credit: "Illustrative footage · Pexels", attribution: "Video by Ann on Pexels (https://www.pexels.com/video/2/)" });

    const sa = fakeWeb({
      wiki: { Sydney_Harbour_Bridge: { type: "standard", originalimage: { source: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Bridge.jpg" } } },
      commons: { "File:Bridge.jpg": [commonsPage("Bridge.jpg", "CC BY-SA 4.0")] },
    });
    expect(await candidatesFor({ scene: "", subject: "Sydney Harbour Bridge", seconds: 6 }, { keys: {}, fetcher: sa.fetcher })).toEqual([]);
  });

  it("without a Wikipedia photo, uses only Commons files whose name carries the whole name; retries a busy search once", async () => {
    const { fetcher, calls } = fakeWeb({
      busyOnce: true,
      commons: { "Jane Smith filetype:bitmap": [commonsPage("Jane_Smith_2024.jpg", "CC BY 4.0"), commonsPage("Jane_Austen.jpg", "CC BY 4.0"), commonsPage("Crowd.jpg", "CC BY 4.0")] },
    });
    const list = await candidatesFor({ scene: "", subject: "Jane Smith", seconds: 5 }, { keys: {}, fetcher, retryMs: 1 });
    expect(list.map((c) => c.id)).toEqual(["commons-File:Jane_Smith_2024.jpg"]);
    expect(calls.filter((u) => u.includes("generator=search"))).toHaveLength(2);
  });

  it("without stock keys, uses freely licensed Commons video clips, picking the ready-made copy closest to 1080 tall", async () => {
    const vid = (title: string, licence: string, duration = 20) => ({
      title: `File:${title}`,
      videoinfo: [
        {
          url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/${title}`,
          size: 900_000_000,
          width: 3840,
          height: 2160,
          duration,
          mime: "video/webm",
          descriptionurl: `https://commons.wikimedia.org/wiki/File:${title}`,
          extmetadata: { LicenseShortName: { value: licence }, Artist: { value: "Sam" } },
          derivatives: [
            { src: "https://upload.wikimedia.org/x.360p.webm", type: 'video/webm; codecs="vp9, opus"', width: 640, height: 360 },
            { src: "https://upload.wikimedia.org/x.720p.webm", type: 'video/webm; codecs="vp9, opus"', width: 1280, height: 720 },
            { src: "https://upload.wikimedia.org/x.1080p.webm", type: 'video/webm; codecs="vp9, opus"', width: 1920, height: 1080 },
          ],
        },
      ],
    });
    const { fetcher } = fakeWeb({ busyOnce: true, commons: { "fireworks filetype:video": [vid("Fireworks.webm", "CC BY 3.0"), vid("Shared.webm", "CC BY-SA 4.0"), vid("Short.webm", "CC0", 1)] } });
    const list = await candidatesFor({ scene: "fireworks", seconds: 5 }, { keys: {}, fetcher, retryMs: 1 });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "video", ext: "webm", url: "https://upload.wikimedia.org/x.1080p.webm", illustrative: true, credit: "Illustrative footage · Wikimedia Commons", attribution: "Video by Sam, CC BY 3.0, via Wikimedia Commons (https://commons.wikimedia.org/wiki/File:Fireworks.webm)" });
    // An original small enough is used when there is no ready-made copy; a huge one is not.
    expect(bestCommonsVideo({ url: "https://u/o.webm", mime: "video/webm", size: 5_000_000, height: 1080 })).toEqual({ url: "https://u/o.webm", ext: "webm" });
    expect(bestCommonsVideo({ url: "https://u/o.webm", mime: "video/webm", size: 900_000_000, height: 2160 })).toBeNull();
  });

  it("without stock keys, searches Commons for the scene", async () => {
    const { fetcher } = fakeWeb({ commons: { "fireworks filetype:bitmap": [commonsPage("Fireworks.jpg", "CC0", { width: 1200, height: 1800 })] } });
    const list = await candidatesFor({ scene: "fireworks", seconds: 5 }, { keys: {}, fetcher });
    expect(list).toHaveLength(1);
    expect(list[0]!.landscape).toBe(false);
    expect(list[0]).toMatchObject({ illustrative: true, credit: "Illustrative photo · Wikimedia Commons · CC0" });
  });

  it("downloads one picture per sentence, never the same one twice, skips failed downloads and leaves a gap when nothing fits", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "footage-"));
    const { fetcher } = fakeWeb({ pexelsVideos: [pexelsVideo(1, 20), pexelsVideo(2, 20)] });
    const downloads: string[] = [];
    const download = async (c: Candidate, file: string) => {
      downloads.push(c.id);
      if (c.id === "pexels-v-1" && downloads.length === 1) throw new Error("broken");
      await fs.writeFile(file, "x");
    };
    const shots = await gatherFootage(
      [
        { scene: "city", seconds: 4 },
        { scene: "city", seconds: 4 },
        { scene: "city", seconds: 4 },
      ],
      dir,
      { keys: { pexels: "k" }, fetcher, download },
    );
    expect(shots.map((s) => s && path.basename(s.file))).toEqual(["shot0.mp4", "shot1.mp4", null]);
    expect(footageCredits(shots)).toEqual(["Video by Ann on Pexels (https://www.pexels.com/video/2/)", "Video by Ann on Pexels (https://www.pexels.com/video/1/)"]);
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe("footage render", () => {
  it("gives each sentence a scene up to the next one, the last running to the end", () => {
    expect(sceneSpans([{ start: 0.1, end: 3 }, { start: 3.3, end: 7 }, { start: 7.2, end: 9 }], 11)).toEqual([
      { start: 0, end: 3.3 },
      { start: 3.3, end: 7.2 },
      { start: 7.2, end: 11 },
    ]);
  });

  it("loops short clips, skips the start of long ones and encodes every scene the same way", () => {
    const short = sceneArgs({ kind: "video", file: "c.mp4", duration: 3 }, 5, "s.mp4", 0);
    expect(short).toContain("-stream_loop");
    expect(short).not.toContain("-ss");
    const long = sceneArgs({ kind: "video", file: "c.mp4", duration: 20 }, 5, "s.mp4", 0);
    expect(long[long.indexOf("-ss") + 1]).toBe("1.50");
    const photo = sceneArgs({ kind: "image", file: "p.jpg", landscape: true }, 4, "s.mp4", 1);
    expect(photo[photo.indexOf("-frames:v") + 1]).toBe("120");
    expect(photo.join(" ")).toMatch(/boxblur/);
    for (const a of [short, long, photo]) {
      expect(a.join(" ")).toMatch(/format=yuv420p,setparams=range=tv/);
      expect(a).toContain("-chroma_sample_location");
    }
  });

  it("never lets ffmpeg rebuild its filters where scenes meet, which would drop the text layer", () => {
    const a = buildFootageArgs("scenes.txt", "overlays.txt", "v.wav", "out.mp4", 30.5);
    expect(a.filter((x) => x === "-reinit_filter")).toHaveLength(2);
    expect(a[a.indexOf("-t") + 1]).toBe("30.500");
  });
});

describe("footage in the news post", () => {
  const script: NewsScript = {
    title: "Fireworks light up Sydney",
    hook: "A million people watched.",
    hookSubject: "Sydney Opera House",
    lines: [
      { say: "One.", screen: "One", scene: "fireworks night" },
      { say: "Two.", screen: "Two crowds" },
    ],
    summary: "Summary.",
    hashtags: ["Sydney"],
  };
  const story: PickedStory = { topic: "Sydney fireworks", category: "world", items: [], outlets: [] };

  it("asks for a picture per sentence, falling back to the on-screen phrase", () => {
    expect(shotWants(script, story)).toEqual([
      { scene: "fireworks night", subject: "Sydney Opera House", seconds: 0, say: "A million people watched." },
      { scene: "fireworks night", seconds: 0, say: "One." },
      { scene: "Two crowds", seconds: 0, say: "Two." },
    ]);
  });

  it("credits the footage in the description", () => {
    const text = newsPostText(script, story, ["Video by Ann on Pexels (https://www.pexels.com/video/2/)"]);
    expect(text).toContain(`${NEWS_CREDITS_HEADING}\n- Video by Ann on Pexels`);
    expect(newsPostText(script, story)).not.toContain(NEWS_CREDITS_HEADING);
  });

  it("reads the saved keys and ignores a key it cannot decrypt", () => {
    expect(footageKeysOf({ footage: { pexels: encryptSecret("abc"), pixabay: "garbage" } })).toEqual({ pexels: "abc", pixabay: undefined });
    expect(footageKeysOf({})).toEqual({ pexels: undefined, pixabay: undefined });
  });
});
