import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, like } from "drizzle-orm";

const m = vi.hoisted(() => ({
  runAI: vi.fn(),
  narrate: vi.fn(),
  render: vi.fn(),
  page: vi.fn(),
}));
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => m.runAI(...a) }));
vi.mock("@/server/shorts/tts", async (orig) => ({ ...(await orig<typeof import("@/server/shorts/tts")>()), narrate: (...a: unknown[]) => m.narrate(...a), ttsAvailable: async () => true }));
vi.mock("@/server/shorts/render", async (orig) => ({ ...(await orig<typeof import("@/server/shorts/render")>()), renderNewsShort: (...a: unknown[]) => m.render(...a) }));
vi.mock("@/server/creative/video", async (orig) => ({ ...(await orig<typeof import("@/server/creative/video")>()), ffmpegAvailable: async () => true }));
vi.mock("@/server/research/web", () => ({ fetchPublicPage: (...a: unknown[]) => m.page(...a) }));
vi.mock("@/server/creative/site-brand", async (orig) => ({ ...(await orig<typeof import("@/server/creative/site-brand")>()), fetchGoogleFont: async () => null }));

import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { assets, connectors, decisions, organizations, posts, products } from "@/db/schema";
import { encryptSecret } from "@/server/crypto";
import { publishDue } from "@/server/agents/publishing";
import { collectHeadlines, googleNewsOutlet, type Headline } from "@/server/shorts/feeds";
import { AI_NOTE, MAX_PER_RUN, newsPostText, newsShorts } from "@/server/shorts";
import { GROW_AT_VIEWS, NEWS_MAX, NEWS_MIN, NEWS_START, clampPerDay, median, nextPerDay, slotTimes } from "@/server/shorts/ramp";
import { OUTRO_S, buildNewsArgs, buildNewsTimeline, concatList } from "@/server/shorts/render";
import { captionChunks, cleanHeadline, isCovered, newsTitle, pickStories, timeChunks, wordCount, type NewsScript, type PickedStory } from "@/server/shorts/script";
import { collectTrends, parseTraffic, parseTrendsFeed, trafficLabel, trendMatches, type Trend } from "@/server/shorts/trends";
import { isNewsTopic, newsCore } from "@/server/shorts/topic";
import { cgroupCpus, encodeWav, joinClips, speakable, trimSilence } from "@/server/shorts/tts";
import { headlineSize } from "@/server/shorts/frames";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await createTestDb()));
afterAll(async () => close());
beforeEach(() => {
  m.runAI.mockReset();
  m.narrate.mockReset();
  m.render.mockReset();
  m.page.mockReset();
  m.page.mockRejectedValue(new Error("blocked"));
});

const NOW = new Date("2027-03-10T08:00:00Z");
const DAY = 86_400_000;

describe("news Shorts ramp", () => {
  it("starts at 5 and holds until enough videos are old enough to judge", () => {
    expect(clampPerDay(undefined)).toBe(NEWS_START);
    const d = nextPerDay(undefined, { measured: 2, medianViews: 900, removed: 0 }, null, NOW);
    expect(d).toMatchObject({ perDay: 5, changed: false });
  });

  it("steps up by 2 on healthy views, at most every 3 days, never above 20", () => {
    const good = { measured: 10, medianViews: GROW_AT_VIEWS + 1, removed: 0 };
    expect(nextPerDay(5, good, null, NOW)).toMatchObject({ perDay: 7, changed: true });
    expect(nextPerDay(7, good, new Date(NOW.getTime() - DAY), NOW)).toMatchObject({ perDay: 7, changed: false });
    expect(nextPerDay(19, good, new Date(NOW.getTime() - 4 * DAY), NOW).perDay).toBe(NEWS_MAX);
    expect(nextPerDay(20, good, null, NOW)).toMatchObject({ perDay: 20, changed: false });
  });

  it("halves at once after any removal, whatever the views", () => {
    const d = nextPerDay(12, { measured: 30, medianViews: 5000, removed: 1 }, new Date(NOW.getTime() - 3_600_000), NOW);
    expect(d).toMatchObject({ perDay: 6, changed: true });
    expect(nextPerDay(4, { measured: 0, medianViews: 0, removed: 2 }, null, NOW).perDay).toBe(NEWS_MIN);
  });

  it("slows down when views stay low, but not below 3", () => {
    const low = { measured: 12, medianViews: 4, removed: 0 };
    expect(nextPerDay(9, low, null, NOW)).toMatchObject({ perDay: 7, changed: true });
    expect(nextPerDay(3, low, null, NOW)).toMatchObject({ perDay: 3, changed: false });
  });

  it("spreads slots from 06:00 to 23:00 UTC", () => {
    const day = new Date("2027-03-10T00:00:00Z");
    const s = slotTimes(day, 5);
    expect(s).toHaveLength(5);
    expect(s[0]!.getUTCHours()).toBeGreaterThanOrEqual(6);
    expect(s[4]!.getUTCHours()).toBeLessThan(23);
    expect(new Set(s.map((d) => d.getTime())).size).toBe(5);
    expect(median([1, 9, 3])).toBe(3);
    expect(median([1, 2, 3, 10])).toBe(2.5);
  });
});

describe("news feeds", () => {
  it("drops old and duplicate items, numbers the rest and reads Google News for its outlets only", async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes("google"))
        return [{ source: "rss" as const, url: "https://news.google.com/rss/articles/x", title: "Huge solar storm lights up skies - Reuters", excerpt: "<a>...</a>", publishedAt: new Date(NOW.getTime() - 3_600_000), signals: {} }];
      return [
        { source: "rss" as const, url: "https://bbc.example/a", title: "Huge solar storm lights up skies across Europe", excerpt: "Auroras were seen as far south as Spain.", publishedAt: new Date(NOW.getTime() - 2 * 3_600_000), signals: {} },
        { source: "rss" as const, url: "https://bbc.example/b", title: "Huge solar storm lights up skies across Europe", excerpt: "duplicate", publishedAt: null, signals: {} },
        { source: "rss" as const, url: "https://bbc.example/c", title: "A story from three days ago that is stale", excerpt: "", publishedAt: new Date(NOW.getTime() - 3 * DAY), signals: {} },
      ];
    });
    const h = await collectHeadlines({ now: NOW, fetcher, feeds: [{ outlet: "BBC News", url: "https://bbc.example/rss" }, { outlet: "Google News", url: "https://news.google.com/rss", rankOnly: true }] });
    expect(h.map((x) => [x.id, x.outlet, x.rankOnly])).toEqual([
      [1, "BBC News", false],
      [2, "Reuters", true],
    ]);
    expect(h[1]!.title).toBe("Huge solar storm lights up skies");
    expect(h[1]!.summary).toBe("");
    expect(googleNewsOutlet("Some headline - The Associated Press")).toBe("The Associated Press");
  });
});

const head = (id: number, outlet: string, title: string, rankOnly = false): Headline => ({ id, outlet, title, summary: `${title}. More detail here.`, url: `https://${outlet.replace(/\W/g, "").toLowerCase()}.example/${id}`, publishedAt: NOW, rankOnly });

describe("story picking", () => {
  it("keeps only stories reported by two outlets with at least one direct source", async () => {
    const headlines = [head(1, "BBC News", "Solar storm"), head(2, "NPR", "Solar storm seen"), head(3, "BBC News", "Only one outlet"), head(4, "Reuters", "Google only", true), head(5, "AP", "Google only too", true)];
    m.runAI.mockResolvedValueOnce({
      ok: true,
      costMicros: 10,
      data: {
        stories: [
          { topic: "Solar storm", category: "science", items: [1, 2] },
          { topic: "One outlet", category: "world", items: [3] },
          { topic: "Google only", category: "Tech", items: [4, 5] },
        ],
      },
    });
    const r = await pickStories(db, { organizationId: 1, productId: 1, headlines, recentTopics: ["Old story"], want: 2 });
    expect(r.stories.map((s) => s.topic)).toEqual(["Solar storm"]);
    expect(r.stories[0]!.outlets).toEqual(["BBC News", "NPR"]);
    const prompt = (m.runAI.mock.calls[0]![1] as { prompt: string; system: string }).prompt;
    expect(prompt).toContain("Old story");
    expect((m.runAI.mock.calls[0]![1] as { system: string }).system).toMatch(/Never pick/);
  });
});

const TRENDS_XML = `<rss><channel><item><title>solar storm</title><ht:approx_traffic>50K+</ht:approx_traffic>
<ht:news_item><ht:news_item_title>Solar storm brings northern lights to Spain</ht:news_item_title><ht:news_item_url>https://www.reuters.com/a</ht:news_item_url><ht:news_item_source>Reuters</ht:news_item_source></ht:news_item>
<ht:news_item><ht:news_item_title>Bad link</ht:news_item_title><ht:news_item_url>javascript:x</ht:news_item_url><ht:news_item_source>X</ht:news_item_source></ht:news_item>
</item><item><title>ben roethlisberger</title><ht:approx_traffic>5000+</ht:approx_traffic></item></channel></rss>`;

describe("Google Trends", () => {
  it("reads searches, volumes and their articles, and merges the same search across countries", async () => {
    expect(parseTraffic("5000+")).toBe(5000);
    expect(parseTraffic("50K+")).toBe(50_000);
    expect(parseTraffic("2M+")).toBe(2_000_000);
    expect(parseTraffic("lots")).toBe(0);
    const one = parseTrendsFeed(TRENDS_XML, "US");
    expect(one[0]).toMatchObject({ term: "solar storm", traffic: 50_000, geos: ["US"] });
    expect(one[0]!.news).toEqual([{ title: "Solar storm brings northern lights to Spain", url: "https://www.reuters.com/a", outlet: "Reuters" }]);
    const all = await collectTrends({ geos: ["US", "GB", "NG"], fetcher: async (url) => (url.endsWith("NG") ? Promise.reject(new Error("down")) : TRENDS_XML) });
    expect(all[0]).toMatchObject({ id: "T1", term: "solar storm", traffic: 100_000, geos: ["US", "GB"] });
    expect(all[0]!.news).toHaveLength(1);
    expect(all[1]).toMatchObject({ id: "T2", term: "ben roethlisberger", traffic: 10_000 });
    expect(trafficLabel(100_000)).toBe("100K+");
  });

  it("ties a search to headlines only when its words are really there", () => {
    expect(trendMatches("solar storm", ["Huge solar storm lights up the sky"])).toBe(true);
    expect(trendMatches("solar storm", ["Storm Darragh hits the coast"])).toBe(false);
    expect(trendMatches("ben roethlisberger", ["Ben Roethlisberger advances in Hall of Fame vote"])).toBe(true);
    expect(trendMatches("chelsea vs arsenal tickets", ["Chelsea beat Arsenal in a London derby"])).toBe(true);
    expect(trendMatches("", ["anything"])).toBe(false);
  });

  it("picks only stories tied to a search, adds the search's articles as sources and puts the most searched first", async () => {
    const trends: Trend[] = [
      { id: "T1", term: "geneva talks", traffic: 2_000, geos: ["GB"], news: [{ title: "Geneva talks resume after pause", url: "https://apnews.com/g", outlet: "AP News" }] },
      { id: "T2", term: "solar storm", traffic: 90_000, geos: ["US"], news: [{ title: "Solar storm brings auroras south", url: "https://reuters.com/s", outlet: "Reuters" }] },
      { id: "T3", term: "taylor swift", traffic: 500_000, geos: ["US"], news: [] },
    ];
    const headlines = [head(1, "BBC News", "Solar storm lights up skies"), head(2, "France 24", "Geneva talks restart"), head(3, "NPR", "New battery charges fast")];
    m.runAI.mockResolvedValueOnce({
      ok: true,
      costMicros: 1,
      data: {
        stories: [
          { topic: "Geneva talks", category: "world", trend: "T1", items: [2] },
          { topic: "Battery", category: "tech", items: [3] },
          { topic: "Battery again", category: "tech", trend: "T3", items: [3] },
          { topic: "Solar storm", category: "science", trend: "t2", items: [1] },
        ],
      },
    });
    const r = await pickStories(db, { organizationId: 1, productId: 1, headlines, trends, recentTopics: [], want: 2 });
    expect(r.stories.map((x) => x.topic)).toEqual(["Solar storm", "Geneva talks"]);
    expect(r.stories[0]!.trend).toMatchObject({ term: "solar storm", traffic: 90_000 });
    expect(r.stories[0]!.outlets).toEqual(["BBC News", "Reuters"]);
    expect(r.note).toBeUndefined();
    const call = m.runAI.mock.calls[0]![1] as { prompt: string; system: string };
    expect(call.prompt).toContain('T2. "solar storm" (90K+ searches in US)');
    expect(call.system).toMatch(/searching for right now/);
  });

  it("does not tie a story to a search its own headlines never mention, nor borrow that search's articles", async () => {
    const trends: Trend[] = [
      { id: "T1", term: "new year's eve", traffic: 40_000, geos: ["GB"], news: [{ title: "Sydney expects a million people for New Year's Eve fireworks", url: "https://smh.com.au/n", outlet: "SMH" }] },
      { id: "T2", term: "kering", traffic: 2_000, geos: ["FR"], news: [{ title: "Kering shares fall after CEO remarks", url: "https://reuters.com/k", outlet: "Reuters" }, { title: "Arsenal win again", url: "https://bbc.co.uk/a", outlet: "BBC" }] },
    ];
    const headlines = [head(1, "BBC News", "Gucci boss apologises for saying big spenders are milked like cows"), head(2, "CNN", "Kering CEO apologises for Gucci cows remark")];
    m.runAI.mockResolvedValueOnce({
      ok: true,
      costMicros: 1,
      data: { stories: [{ topic: "Gucci boss apologises", category: "business", trend: "T1", items: [1, 2] }, { topic: "Kering CEO apology", category: "business", trend: "T2", items: [1, 2] }] },
    });
    const r = await pickStories(db, { organizationId: 1, productId: 1, headlines, trends, recentTopics: [], want: 2 });
    expect(r.stories.map((x) => x.trend?.term)).toEqual(["kering"]);
    // The search's article about the story is added; its unrelated article is not.
    expect(r.stories[0]!.items.map((h) => h.outlet)).toEqual(["BBC News", "CNN", "Reuters"]);
  });

  it("skips a story the channel already covered, even reworded, and the same story twice in one pick", async () => {
    expect(isCovered("Kering/Gucci CEO apologises for 'milked like cows' remarks", ["Gucci boss apologises for saying big spenders are 'milked like cows'"])).toBe(true);
    expect(isCovered("Fulham vs Arsenal Premier League preview and team news", ["Premier League: Villa lead Liverpool, Man Utd, Brentford"])).toBe(false);
    const headlines = [head(1, "BBC News", "Gucci boss apologises over cows remark"), head(2, "CNN", "Gucci CEO sorry for cows remark"), head(3, "NPR", "Solar storm lights up skies"), head(4, "AP", "Solar storm seen in Spain")];
    m.runAI.mockResolvedValueOnce({
      ok: true,
      costMicros: 1,
      data: {
        stories: [
          { topic: "Gucci CEO apologises for cows remark", category: "business", items: [1, 2] },
          { topic: "Solar storm lights up skies", category: "science", items: [3, 4] },
          { topic: "Solar storm brings auroras to skies", category: "science", items: [3, 4] },
        ],
      },
    });
    const r = await pickStories(db, { organizationId: 1, productId: 1, headlines, recentTopics: ["Gucci boss apologises for saying big spenders are milked like cows"], want: 3 });
    expect(r.stories.map((x) => x.topic)).toEqual(["Solar storm lights up skies"]);
  });
});

describe("video titles", () => {
  it("never contradicts the narration: keeps a title that restates it, else picks the headline that matches it", () => {
    const tennis: PickedStory = {
      topic: "Six Kings Slam",
      category: "sports",
      items: [head(1, "Forbes", "Djokovic faces Zverev for $6 million prize in Six Kings Slam"), head(2, "BBC Sport", "Djokovic beats Zverev to reach Six Kings Slam final against Musetti")],
      outlets: ["Forbes", "BBC Sport"],
    };
    const narration = "Novak Djokovic beat world number one Alexander Zverev and will face Lorenzo Musetti in the Six Kings Slam final.";
    expect(newsTitle("Djokovic beat Zverev, will face Musetti in final", tennis, narration)).toBe("Djokovic beat Zverev, will face Musetti in final");
    expect(newsTitle("You will not believe this tennis result", tennis, narration)).toBe("Djokovic beats Zverev to reach Six Kings Slam final against Musetti");
  });

  const story: PickedStory = {
    topic: "Solar storm",
    category: "science",
    items: [head(1, "BBC News", "LIVE: Solar storm brings northern lights as far south as Spain - BBC News"), head(2, "NPR", "Northern lights dazzle")],
    outlets: ["BBC News", "NPR"],
  };
  it("cleans labels and outlet names from headlines", () => {
    expect(cleanHeadline("LIVE: Solar storm brings northern lights as far south as Spain - BBC News", "BBC News")).toBe("Solar storm brings northern lights as far south as Spain");
    expect(cleanHeadline("Watch: Kyiv ballet goes on")).toBe("Kyiv ballet goes on");
    expect(cleanHeadline("x ".repeat(80)).length).toBeLessThanOrEqual(100);
  });
  it("keeps a title that follows a source headline and replaces an invented one with the headline", () => {
    expect(newsTitle("Solar storm brings northern lights as far south as Spain", story)).toBe("Solar storm brings northern lights as far south as Spain");
    expect(newsTitle("You won't BELIEVE what happened to the sky", story)).toBe("Solar storm brings northern lights as far south as Spain");
  });
  it("never keeps a title that was cut short, which the fact check reads as half a claim", () => {
    const narration = "A solar storm brings northern lights as far south as Spain, and officials want people to look up tonight.";
    expect(newsTitle("Solar storm brings northern lights as far south as Spain, and officials want people to…", story, narration)).toBe(
      "Solar storm brings northern lights as far south as Spain",
    );
  });
});

const SCRIPT: NewsScript = {
  title: "Why the sky turned pink over Europe",
  hook: "Millions looked up last night and saw the sky glowing pink.",
  lines: [
    { say: "The BBC reports a strong solar storm reached Earth on Tuesday evening.", screen: "Strong solar storm" },
    { say: "NPR says the northern lights were seen much further south than usual.", screen: "Seen far south" },
    { say: "Forecasters say more displays are possible tonight if skies stay clear.", screen: "More tonight?" },
  ],
  summary: "A strong solar storm brought the northern lights far south.",
  hashtags: ["NorthernLights", "Space"],
};

describe("captions and timeline", () => {
  it("splits spoken lines into short chunks and times them inside the sentence", () => {
    const c = captionChunks("The BBC reports a strong solar storm reached Earth on Tuesday evening.");
    expect(c.every((x) => x.length <= 24)).toBe(true);
    expect(c.join(" ")).toBe("The BBC reports a strong solar storm reached Earth on Tuesday evening.");
    const t = timeChunks(c, 2, 6);
    expect(t[0]!.start).toBe(2);
    expect(t[t.length - 1]!.end).toBe(6);
    for (let i = 1; i < t.length; i++) expect(t[i]!.start).toBeCloseTo(t[i - 1]!.end, 3);
  });

  it("builds hook, sentence and closing cards that cover the whole narration", () => {
    const seg = [
      { start: 0.15, end: 3 },
      { start: 3.35, end: 7 },
      { start: 7.2, end: 11 },
      { start: 11.2, end: 15 },
    ];
    const total = 15.6 + OUTRO_S;
    const tl = buildNewsTimeline(SCRIPT, seg, total);
    expect(tl[0]).toMatchObject({ kind: "hook", headline: SCRIPT.title, start: 0 });
    expect(tl.filter((f) => f.kind === "line").map((f) => f.headline)).toContain("Seen far south");
    const last = tl[tl.length - 1]!;
    expect(last).toMatchObject({ kind: "outro", caption: "" });
    expect(last.end).toBeCloseTo(total, 3);
    for (let i = 1; i < tl.length; i++) expect(tl[i]!.start).toBeCloseTo(tl[i - 1]!.end, 3);
    expect(() => buildNewsTimeline(SCRIPT, seg.slice(1), total)).toThrow();
    expect(wordCount(SCRIPT)).toBeGreaterThan(40);
  });

  it("writes a concat list that repeats the last frame and muxes the narration", () => {
    const list = concatList(["/a/f0.png", "/a/f1.png"], [1.25, 2]);
    expect(list).toContain("file '/a/f0.png'\nduration 1.250");
    expect(list.trim().endsWith("file '/a/f1.png'")).toBe(true);
    const args = buildNewsArgs("/a/list.txt", "/a/voice.wav", "/a/out.mp4");
    expect(args).toEqual(expect.arrayContaining(["-map", "1:a", "-c:a", "aac", "-shortest"]));
    expect(args[args.indexOf("-af") + 1]).toContain("apad");
    expect(headlineSize("Short", "line")).toBeGreaterThan(headlineSize("A much longer on-screen phrase here", "line"));
  });
});

describe("narration audio", () => {
  it("trims silence, joins clips with pauses and reports where each starts", () => {
    const clip = (n: number) => {
      const a = new Float32Array(n + 2000);
      a.fill(0.5, 1000, 1000 + n);
      return a;
    };
    const t = trimSilence(clip(2400));
    expect(t.length).toBeLessThan(2400 + 2000);
    const j = joinClips([clip(24_000), clip(12_000)], [0.5], 24_000);
    expect(j.segments).toHaveLength(2);
    expect(j.segments[1]!.start - j.segments[0]!.end).toBeCloseTo(0.5, 2);
    const wav = Buffer.from(j.wav);
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(24_000);
    expect(encodeWav(new Float32Array([0, 1, -1]), 8000).byteLength).toBe(44 + 6);
    expect(speakable("Prices rose 5% — “sharply” & fast #News")).toBe("Prices rose 5 percent, sharply and fast News");
  });

  it("reads the container's CPU quota so the voice never runs more threads than it may use", () => {
    expect(cgroupCpus(() => "200000 100000\n")).toBe(2);
    expect(cgroupCpus(() => "max 100000")).toBeNull();
    expect(
      cgroupCpus(() => {
        throw new Error("no cgroup");
      }),
    ).toBeNull();
  });
});

describe("news post text", () => {
  it("names the outlets with links, adds the AI note and keeps the story part comparable", () => {
    const story: PickedStory = { topic: "Solar storm", category: "science", items: [head(1, "BBC News", "Solar storm"), head(2, "NPR", "Solar"), head(3, "Reuters", "x", true)], outlets: ["BBC News", "NPR", "Reuters"] };
    const text = newsPostText(SCRIPT, story);
    expect(text.split("\n")[0]).toBe(SCRIPT.title);
    expect(text).toContain("- BBC News: https://bbcnews.example/1");
    expect(text).not.toContain("reuters.example");
    expect(text).toContain(AI_NOTE);
    expect(text).toMatch(/#Shorts #News #NorthernLights/);
    expect(newsCore(text)).toBe(`${SCRIPT.title}\n\n${SCRIPT.summary}`);
    expect(isNewsTopic("news: Solar storm")).toBe(true);
    expect(isNewsTopic("cadence: tip")).toBe(false);
  });
});

async function newsOrg(opts: { youtube?: boolean; perDay?: number } = {}) {
  const org = await makeOrg(db, { autonomyLevel: 5, mode: "autonomous", zeroBudget: true });
  await db.update(organizations).set({ newsShorts: { enabled: true, ...(opts.perDay ? { perDay: opts.perDay } : {}) } }).where(eq(organizations.id, org.id));
  if (opts.youtube !== false)
    await db.insert(connectors).values({ organizationId: org.id, kind: "youtube", name: "YouTube", status: "operational", accountLabel: "Channel “Daily Trends”", config: { clientId: "c" }, encryptedSecret: encryptSecret(JSON.stringify({ clientSecret: "s", refreshToken: "r" })) });
  return org;
}

const HEADLINES: Headline[] = [
  head(1, "BBC News", "Solar storm lights up skies"),
  head(2, "NPR", "Northern lights seen far south"),
  head(3, "BBC News", "New battery charges in minutes"),
  head(4, "The Verge", "Battery breakthrough claims"),
  head(5, "Al Jazeera", "Talks resume in Geneva"),
  head(6, "France 24", "Geneva talks restart"),
  ...Array.from({ length: 8 }, (_, i) => head(10 + i, "DW", `Filler headline number ${i} about something`)),
];

function aiRouter(opts: { failCheckFor?: string; fixable?: boolean; checks?: string[]; direct?: boolean } = {}) {
  m.runAI.mockImplementation(async (_db: unknown, call: { purpose: string; prompt: string }) => {
    if (call.purpose === "news shorts: fix script") return { ok: true, costMicros: 2, data: { ...SCRIPT, hook: "Fixed hook: millions looked up last night and saw the sky glowing pink." } };
    if (call.purpose === "news shorts: pick stories")
      return {
        ok: true,
        costMicros: 5,
        data: {
          stories: [
            { topic: "Solar storm", category: "science", items: [1, 2] },
            { topic: "Battery breakthrough", category: "tech", items: [3, 4] },
            { topic: "Geneva talks", category: "world", items: [5, 6] },
          ],
        },
      };
    if (call.purpose === "news shorts: script") {
      const topic = call.prompt.match(/^Story: (.*)$/m)?.[1] ?? "x";
      return { ok: true, costMicros: 7, data: { ...SCRIPT, title: `${topic}: what we know` } };
    }
    if (call.purpose === "news shorts: fact check") {
      // The check sees the story's sources; the failing story is recognised by its headline there.
      opts.checks?.push(call.prompt);
      const bad = opts.failCheckFor && call.prompt.includes(opts.failCheckFor) && !(opts.fixable && call.prompt.includes("Fixed hook"));
      return {
        ok: true,
        costMicros: 3,
        data: { claims: [{ claim: "The storm peaked on Monday", verdict: bad ? "unsupported" : "supported", why: bad ? "the date is not in the sources" : "" }, { claim: "Seen far south", verdict: "minor", why: "wording" }], copied: false },
      };
    }
    if (call.purpose === "news shorts: direct" && opts.direct)
      return {
        ok: true,
        costMicros: 4,
        data: {
          shots: [
            { n: 0, move: "push_in", cut: "punch", pace: 2, why: "open on the sky" },
            { n: 1, move: "pan_left", cut: "cut", pace: 2, graphic: { type: "points", title: "What happened", items: ["A solar storm", "Lights seen far south"] }, why: "sum it up" },
            { n: 2, move: "hold", cut: "flash", pace: 1, graphic: { type: "number", value: "99", suffix: "%", label: "made up" }, why: "" },
          ],
        },
      };
    return { ok: false, reason: "error", message: `unexpected ${call.purpose}`, costMicros: 0 };
  });
  m.narrate.mockResolvedValue({ wav: new Uint8Array(100), durationS: 16, segments: [0, 1, 2, 3].map((i) => ({ start: i * 4, end: i * 4 + 3.5 })) });
  m.render.mockImplementation(async () => ({ ok: true, bytes: new Uint8Array(20_000).map((_, i) => (i * 7 + Math.floor(Math.random() * 255)) % 256), durationMs: 17_600, frames: 12, shots: 3, credits: ["Video by Ann on Pexels (https://www.pexels.com/video/2/)"] }));
}

// At 10 a day the slots are 1.7 hours apart, so two fall in the three hours after 10:00 UTC.
const JOB_NOW = new Date("2027-03-10T10:00:00Z");

describe("hourly news Shorts job", () => {
  it("makes videos for the slots coming up, as scheduled YouTube posts with sources", async () => {
    const org = await newsOrg({ perDay: 10 });
    aiRouter();
    const run = await newsShorts(db, JOB_NOW, { organizationId: org.id, headlines: HEADLINES, trends: [] });
    // Without Google Trends (none given here) the run says it fell back to coverage.
    expect(run.skipped).toEqual([expect.stringMatching(/Google Trends could not be read/)]);
    expect(run.created).toBe(MAX_PER_RUN);
    const rows = await db.select().from(posts).where(and(eq(posts.organizationId, org.id), like(posts.topic, "news: %")));
    expect(rows).toHaveLength(MAX_PER_RUN);
    for (const r of rows) {
      expect(r).toMatchObject({ channel: "youtube", status: "scheduled", source: "ai", angle: "news" });
      expect(r.body).toMatch(/\[\[video:\d+\]\]/);
      expect(r.body).toContain("Sources:");
      expect(r.body).toContain("Footage and photos:\n- Video by Ann on Pexels");
      // Titled by the news: the script's "...: what we know" title is replaced by a source headline.
      expect(HEADLINES.map((h) => h.title)).toContain(r.body.split("\n")[0]);
      expect(r.scheduledAt!.getTime()).toBeGreaterThan(JOB_NOW.getTime());
      expect(r.scheduledAt!.getTime()).toBeLessThanOrEqual(JOB_NOW.getTime() + 3 * 3_600_000);
    }
    expect(new Set(rows.map((r) => r.topic)).size).toBe(rows.length);
    const [o] = await db.select().from(organizations).where(eq(organizations.id, org.id));
    expect(o!.newsShorts).toMatchObject({ enabled: true, perDay: 10 });
    expect(o!.newsShorts.checkedAt).toBeTruthy();
    expect(o!.newsShorts.productId).toBeTypeOf("number");
    const [p] = await db.select().from(products).where(eq(products.id, o!.newsShorts.productId!));
    expect(p).toMatchObject({ autonomous: false, name: "Daily Trends (news Shorts)" });
    // The channel name from the connection is drawn on the cards.
    expect((m.render.mock.calls[0]![2] as { channelName: string }).channelName).toBe("Daily Trends");
    // Every spoken sentence asks for a picture, timed by the narration.
    const footage = m.render.mock.calls[0]![6] as { wants: { scene: string }[]; segments: unknown[]; keys: object };
    expect(footage.wants).toHaveLength(footage.segments.length);
    expect(footage.wants.every((w) => w.scene.length > 0)).toBe(true);
    expect(footage.keys).toEqual({ pexels: undefined, pixabay: undefined });
    // The creative director chose a style for the story; the renderer got it and the video records the choice.
    const style = m.render.mock.calls[0]![7] as { name: string; maxShotS: number };
    expect(["documentary", "cinematic", "explainer", "energetic", "calm"]).toContain(style.name);
    const videos = await db.select().from(assets).where(eq(assets.organizationId, org.id));
    const creative = (videos[0]!.spec as { creative?: { style: string; opening: string; structure: string } }).creative;
    expect(creative?.style).toBe(style.name);
    expect(creative?.opening.length).toBeGreaterThan(10);

    // The next run an hour later does not fill the same slots again or repeat the stories.
    const again = await newsShorts(db, new Date(JOB_NOW.getTime() + 60_000), { organizationId: org.id, headlines: HEADLINES, trends: [] });
    expect(again.created).toBe(0);
  });

  it("passes the AI director's plan and the reviewer to the renderer and records both with the video", async () => {
    const org = await newsOrg({ perDay: 10 });
    aiRouter({ direct: true });
    m.render.mockImplementation(async () => ({ ok: true, bytes: new Uint8Array(20_000).map((_, i) => (i * 7 + Math.floor(Math.random() * 255)) % 256), durationMs: 17_600, frames: 12, shots: 3, graphics: 1, review: { checked: true, scores: { hook: 8, clarity: 7, relevance: 8 }, notes: [], redone: 0 } }));
    const run = await newsShorts(db, JOB_NOW, { organizationId: org.id, headlines: HEADLINES, trends: [] });
    expect(run.created).toBeGreaterThan(0);
    const footage = m.render.mock.calls[0]![6] as { wants: unknown[]; direction?: { move: string; cut: string; graphic?: { type: string } }[]; review?: unknown };
    // One plan entry per spoken sentence (missing ones filled with the style's defaults).
    expect(footage.direction).toHaveLength(footage.wants.length);
    expect(footage.direction![0]).toMatchObject({ move: "push_in" });
    expect(footage.direction![1]!.graphic).toMatchObject({ type: "points" });
    // A number that is not in the sources never reaches the screen.
    expect(footage.direction![2]!.graphic).toBeUndefined();
    expect(footage.review).toBeTypeOf("function");
    const videos = await db.select().from(assets).where(eq(assets.organizationId, org.id));
    const spec = videos[0]!.spec as { direction?: unknown[]; directionNotes?: string[]; graphics?: number; review?: { scores: object } };
    expect(spec.direction?.length).toBeGreaterThan(0);
    expect(spec.directionNotes?.join(" ")).toMatch(/not in the sources/);
    expect(spec).toMatchObject({ graphics: 1, review: { scores: { hook: 8 } } });
  });

  it("fixes the flagged statements once and checks again, without fact-checking a quoted headline", async () => {
    const org = await newsOrg({ perDay: 10 });
    const checks: string[] = [];
    aiRouter({ failCheckFor: "Solar storm lights up skies", fixable: true, checks });
    const run = await newsShorts(db, JOB_NOW, { organizationId: org.id, headlines: HEADLINES, trends: [] });
    expect(run.created).toBe(MAX_PER_RUN);
    expect(run.skipped.join(" ")).not.toMatch(/fact check/);
    const fixes = m.runAI.mock.calls.filter((c) => (c[1] as { purpose: string }).purpose === "news shorts: fix script");
    expect(fixes).toHaveLength(1);
    expect((fixes[0]![1] as { prompt: string }).prompt).toContain("the date is not in the sources");
    const [row] = await db.select().from(posts).where(and(eq(posts.organizationId, org.id), eq(posts.topic, "news: Solar storm")));
    expect(row).toBeTruthy();
    // The title is a source headline as published, so the checker is not asked to verify it.
    const title = row!.body.split("\n")[0]!;
    expect(HEADLINES.map((h) => h.title)).toContain(title);
    const scriptPart = (prompt: string) => prompt.slice(prompt.indexOf('source="script to check"'));
    expect(checks.every((c) => !scriptPart(c).includes(title))).toBe(true);
  });

  it("tries the next story when one fails its fact check", async () => {
    const org = await newsOrg({ perDay: 10 });
    aiRouter({ failCheckFor: "Solar storm lights up skies" });
    const run = await newsShorts(db, JOB_NOW, { organizationId: org.id, headlines: HEADLINES, trends: [] });
    expect(run.created).toBe(MAX_PER_RUN);
    expect(run.skipped.join(" ")).toMatch(/Solar storm.*fact check/);
    const rows = await db.select({ topic: posts.topic }).from(posts).where(eq(posts.organizationId, org.id));
    expect(rows.map((r) => r.topic)).not.toContain("news: Solar storm");
  });

  it("picks only the categories the connected networks want and posts each video to every network that wants it", async () => {
    const org = await newsOrg({ perDay: 10 });
    await db.insert(connectors).values({ organizationId: org.id, kind: "tiktok", name: "TikTok", status: "operational", accountLabel: "@dailytrends", config: {} });
    const [o] = await db.select().from(organizations).where(eq(organizations.id, org.id));
    // Facebook wants world news but is not connected, so world stories are not picked.
    await db.update(organizations).set({ newsShorts: { ...o!.newsShorts, networks: { youtube: ["science"], tiktok: ["science", "tech"], facebook: ["world"] } } }).where(eq(organizations.id, org.id));
    aiRouter();
    const run = await newsShorts(db, JOB_NOW, { organizationId: org.id, headlines: HEADLINES, trends: [] });
    expect(run.created).toBe(2);
    const pick = m.runAI.mock.calls.find((c) => (c[1] as { purpose: string }).purpose === "news shorts: pick stories")![1] as { system: string };
    expect(pick.system).toContain("Pick only stories in these categories: tech, science.");
    const rows = await db.select().from(posts).where(and(eq(posts.organizationId, org.id), like(posts.topic, "news: %")));
    const on = (topic: string) => rows.filter((r) => r.topic === `news: ${topic}`).map((r) => r.channel).sort();
    expect(on("Solar storm")).toEqual(["tiktok", "youtube"]);
    expect(on("Battery breakthrough")).toEqual(["tiktok"]);
    expect(on("Geneva talks")).toEqual([]);
    // The same video on both networks, at the same time, with a caption made for each.
    const storm = rows.filter((r) => r.topic === "news: Solar storm");
    expect(new Set(storm.map((r) => r.body.match(/\[\[video:\d+\]\]/)![0])).size).toBe(1);
    expect(new Set(storm.map((r) => r.scheduledAt!.getTime())).size).toBe(1);
    expect(storm.find((r) => r.channel === "tiktok")!.body).not.toContain("#Shorts");
    expect(storm.find((r) => r.channel === "youtube")!.body).toContain("#Shorts");
    const [d] = await db.select().from(decisions).where(and(eq(decisions.organizationId, org.id), eq(decisions.action, "news_shorts.scheduled")));
    expect(d!.rationale).toContain("→ YouTube Shorts, TikTok");
    // A video on two networks fills one slot: the next run makes nothing new for the same slots.
    expect((await newsShorts(db, JOB_NOW, { organizationId: org.id, headlines: HEADLINES, trends: [] })).created).toBe(0);
  });

  it("does nothing without a YouTube connection, when switched off, or below autonomy level 4", async () => {
    aiRouter();
    const noYt = await newsOrg({ youtube: false });
    expect((await newsShorts(db, NOW, { organizationId: noYt.id, headlines: HEADLINES, trends: [] })).skipped.join(" ")).toMatch(/no working YouTube/);
    const off = await newsOrg();
    await db.update(organizations).set({ newsShorts: { enabled: false } }).where(eq(organizations.id, off.id));
    expect((await newsShorts(db, NOW, { organizationId: off.id, headlines: HEADLINES, trends: [] })).orgs).toBe(0);
    const low = await newsOrg();
    await db.update(organizations).set({ autonomyLevel: 3 }).where(eq(organizations.id, low.id));
    expect((await newsShorts(db, NOW, { organizationId: low.id, headlines: HEADLINES, trends: [] })).created).toBe(0);
    expect(m.render).not.toHaveBeenCalled();
  });

  it("makes one at once when forced, even with no slot near", async () => {
    const org = await newsOrg();
    aiRouter();
    const late = new Date("2027-03-10T23:30:00Z");
    const run = await newsShorts(db, late, { organizationId: org.id, headlines: HEADLINES, trends: [], force: true });
    expect(run.created).toBe(1);
    const [r] = await db.select().from(posts).where(eq(posts.organizationId, org.id));
    // published as soon as it is ready, so it can be watched straight away
    expect(r!.scheduledAt!.getTime()).toBe(late.getTime());
  });

  it("halves the pace after YouTube removed a video", async () => {
    const org = await newsOrg();
    aiRouter();
    await newsShorts(db, NOW, { organizationId: org.id, headlines: HEADLINES, trends: [] });
    const [o] = await db.select().from(organizations).where(eq(organizations.id, org.id));
    await db.update(organizations).set({ newsShorts: { ...o!.newsShorts, perDay: 10, checkedAt: new Date(NOW.getTime() - DAY).toISOString() } }).where(eq(organizations.id, org.id));
    await db.insert(posts).values({
      organizationId: org.id,
      productId: o!.newsShorts.productId!,
      channel: "youtube",
      body: "Removed one",
      topic: "news: removed",
      status: "published",
      scheduledAt: new Date(NOW.getTime() - 2 * DAY),
      publishedAt: new Date(NOW.getTime() - 2 * DAY),
      lastError: "No longer on the platform: deleted or removed.",
    });
    const run = await newsShorts(db, new Date(NOW.getTime() + 2 * 3_600_000), { organizationId: org.id, headlines: HEADLINES, trends: [] });
    expect(run.ramp.join(" ")).toMatch(/halved to 5/);
    const [after] = await db.select().from(organizations).where(eq(organizations.id, org.id));
    expect(after!.newsShorts.perDay).toBe(5);
  });
});

describe("publishing news posts", () => {
  it("uses the news pace instead of YouTube's one-a-day limit and does not ask for product facts", async () => {
    const org = await makeOrg(db, { autonomyLevel: 5, mode: "autonomous", zeroBudget: true });
    const product = await makeProduct(db, org.id, { name: "News holder" });
    await db.insert(connectors).values({ organizationId: org.id, kind: "youtube", name: "YouTube", status: "operational", config: { clientId: "c" }, encryptedSecret: encryptSecret("{}") });
    const shared = `\n\nSources:\n- BBC News: https://bbc.example/1\n\n${AI_NOTE}\n\n#Shorts #News`;
    await db.insert(posts).values({ organizationId: org.id, productId: product.id, channel: "youtube", body: `First story title${shared}`, topic: "news: first", status: "published", publishedAt: new Date(), scheduledAt: new Date() });
    const [p] = await db
      .insert(posts)
      .values({ organizationId: org.id, productId: product.id, channel: "youtube", body: `A second, different story\n\nOfficials said 40 people and 3 towns were affected.${shared}`, topic: "news: second", status: "scheduled", scheduledAt: new Date(Date.now() - 60_000) })
      .returning();
    await publishDue(db);
    const [row] = await db.select().from(posts).where(eq(posts.id, p!.id));
    expect(row!.status).toBe("publishing");
    expect(NEWS_MAX).toBeGreaterThan(1);
  });
});
