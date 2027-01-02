import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct, makeUser } from "./db";
import type { Db } from "@/db";
import { assistantMessages, connectors, posts, socialAudience } from "@/db/schema";

let db: Db;
let close: () => Promise<void>;
let session: { user: { id: number }; organization: { id: number } };
const runAI = vi.fn();
const getAudience = vi.fn();

vi.mock("@/db", async (orig) => ({ ...(await orig<typeof import("@/db")>()), getDb: async () => db, getSystemDb: async () => db }));
vi.mock("@/server/auth", () => ({ requireSession: async () => session }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => runAI(...a) }));
vi.mock("@/server/connectors/registry", async (orig) => {
  const real = await orig<typeof import("@/server/connectors/registry")>();
  return {
    ...real,
    loadConnector: async (_db: Db, organizationId: number, id: number) => {
      const [row] = await db.select().from(connectors).where(and(eq(connectors.id, id), eq(connectors.organizationId, organizationId)));
      if (!row) return null;
      return { row, publishing: { capabilities: { publish: true, metrics: true, email: false }, getAudience: () => getAudience(row) } };
    },
  };
});

import {
  LEARN_DAYS,
  PLATFORM_GUIDE,
  buildPlaybook,
  hashtagCount,
  learnFromPosts,
  limitHashtags,
  loadPlaybooks,
  playbookPrompt,
  postTraits,
  reachScore,
} from "@/server/social/playbook";
import { audienceLines, audienceSummary, collectAudience } from "@/server/social/audience";
import { briefWindowDays } from "@/server/assistant/answer";
import { briefMe } from "@/app/(app)/talk/actions";
import { runContent } from "@/server/agents/content";
import { parseRich, speakable, speechChunks } from "@/app/(app)/talk/chat";

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());
beforeEach(() => {
  runAI.mockReset();
  getAudience.mockReset();
});

const at = (h: number, daysAgo = 1) => {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  d.setUTCHours(h, 0, 0, 0);
  return d;
};

describe("growth playbook", () => {
  it("weights shares above replies above likes and ignores views", () => {
    expect(reachScore({ likes: 2, reposts: 1, replies: 1, views: 500 })).toBe(2 + 3 + 2);
    expect(reachScore({ favourites: 1, reblogs: 2 })).toBe(7);
    expect(reachScore(null)).toBeNull();
    expect(reachScore({ views: 10 })).toBeNull();
  });

  it("reads post traits without counting links or media markers as text", () => {
    const t = postTraits("Ship faster? #DevOps #OpenSource #CI https://x.io/#frag\n\n[[image:4]]", at(9));
    expect(t.picture).toBe("with a picture");
    expect(t.hashtags).toBe("3 or more hashtags");
    expect(t.question).toBe("asks a question");
    expect(t.link).toBe("with a link");
    expect(t.time).toBe("08:00-12:00 UTC");
    expect(hashtagCount("a #b c#d #e_f")).toBe(2);
  });

  it("learns only with enough posts per group and a clear gap", () => {
    const mk = (id: number, body: string, score: number, h = 10) => ({ id, body, publishedAt: at(h), score, url: null });
    const few = [mk(1, "a [[image:1]]", 9), mk(2, "b", 0)];
    expect(learnFromPosts(few)).toEqual([]);
    const rows = [
      mk(1, "one [[image:1]]", 9, 17),
      mk(2, "two [[image:1]]", 8, 17),
      mk(3, "three [[image:2]]", 10, 17),
      mk(4, "four", 1, 9),
      mk(5, "five", 2, 9),
      mk(6, "six", 1, 9),
    ];
    const insights = learnFromPosts(rows);
    const pic = insights.find((i) => i.trait === "picture");
    expect(pic?.best).toBe("with a picture");
    expect(pic?.bestPosts).toBe(3);
    const pb = buildPlaybook("bluesky", rows);
    expect(pb.hourSource).toBe("measured");
    expect(pb.bestHourUtc).toBe(17);
    expect(pb.topPosts[0]?.excerpt).toBe("three");
    // Even scores never produce an insight.
    expect(learnFromPosts(rows.map((r) => ({ ...r, score: 3 })))).toEqual([]);
  });

  it("falls back to platform guidance for the hour and says the evidence is thin", () => {
    const pb = buildPlaybook("linkedin", []);
    expect(pb.hourSource).toBe("guidance");
    expect(pb.bestHourUtc).toBe(PLATFORM_GUIDE.linkedin!.bestHoursUtc[0]);
    const text = playbookPrompt(pb);
    expect(text).toContain("GROWTH PLAYBOOK FOR LINKEDIN");
    expect(text).toContain("not enough posts with numbers yet");
    expect(text).toContain("engagement bait");
    expect(playbookPrompt(buildPlaybook("email", []))).toBe("");
  });

  it("drops hashtags beyond the limit, last first", () => {
    expect(limitHashtags("Great news #A #B #C #D", 2)).toBe("Great news #A #B");
    expect(limitHashtags("Line one #Keep\n\n#Drop1 #Drop2", 1)).toBe("Line one #Keep");
    expect(limitHashtags("No tags here", 0)).toBe("No tags here");
    expect(limitHashtags("See https://x.io/#anchor and #Tag", 0)).toBe("See https://x.io/#anchor and");
  });

  it("loads only the organisation's own measured posts within the window", async () => {
    const org = await makeOrg(db);
    const other = await makeOrg(db);
    const p = await makeProduct(db, org.id);
    const q = await makeProduct(db, other.id);
    await db.insert(posts).values([
      { organizationId: org.id, productId: p.id, channel: "mastodon", body: "mine", status: "published", publishedAt: at(10), metrics: { favourites: 4 } },
      { organizationId: org.id, productId: p.id, channel: "mastodon", body: "old", status: "published", publishedAt: at(10, LEARN_DAYS + 5), metrics: { favourites: 50 } },
      { organizationId: org.id, productId: p.id, channel: "mastodon", body: "unmeasured", status: "published", publishedAt: at(10) },
      { organizationId: other.id, productId: q.id, channel: "mastodon", body: "theirs", status: "published", publishedAt: at(10), metrics: { favourites: 99 } },
    ]);
    const pb = (await loadPlaybooks(db, org.id, ["mastodon"])).get("mastodon")!;
    expect(pb.measuredPosts).toBe(1);
    expect(pb.topPosts.map((t) => t.excerpt)).toEqual(["mine"]);
  });
});

describe("follower tracking", () => {
  it("saves today's count per account, refreshes at most every few hours, and keeps tenants apart", async () => {
    const org = await makeOrg(db);
    const other = await makeOrg(db);
    const [bsky] = await db.insert(connectors).values({ organizationId: org.id, kind: "bluesky", name: "Bluesky", status: "operational", config: {} }).returning();
    await db.insert(connectors).values({ organizationId: org.id, kind: "linkedin", name: "LinkedIn", status: "operational", config: {} });
    await db.insert(connectors).values({ organizationId: other.id, kind: "mastodon", name: "M", status: "operational", config: {} });
    getAudience.mockResolvedValue({ followers: 12, following: 3, posts: 40, account: "@me.bsky.social" });

    const r1 = await collectAudience(db, { organizationId: org.id });
    expect(r1).toMatchObject({ checked: 1, saved: 1, errors: [] });
    const r2 = await collectAudience(db, { organizationId: org.id });
    expect(r2.skipped).toBe(1);
    getAudience.mockResolvedValue({ followers: 15, account: "@me.bsky.social" });
    await collectAudience(db, { organizationId: org.id, force: true });

    const rows = await db.select().from(socialAudience).where(eq(socialAudience.organizationId, org.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ connectorId: bsky!.id, channel: "bluesky", followers: 15 });
    expect(await db.select().from(socialAudience).where(eq(socialAudience.organizationId, other.id))).toHaveLength(0);
  });

  it("reports changes only once a snapshot is old enough", async () => {
    const org = await makeOrg(db);
    const [c] = await db.insert(connectors).values({ organizationId: org.id, kind: "mastodon", name: "M", status: "operational", config: {} }).returning();
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    await db.insert(socialAudience).values([
      { organizationId: org.id, connectorId: c!.id, channel: "mastodon", account: "@a@x", day: day(9), followers: 20 },
      { organizationId: org.id, connectorId: c!.id, channel: "mastodon", account: "@a@x", day: day(0), followers: 26 },
    ]);
    const [a] = await audienceSummary(db, org.id);
    expect(a!.followers).toBe(26);
    expect(a!.change(7)).toBe(6);
    expect(a!.change(30)).toBeNull();
    expect(audienceLines([a!], 7)[0]).toContain("26 followers (+6 in 7 days)");
    expect(audienceLines([a!], 30)[0]).toContain("not measurable yet");
  });

  it("records a platform error without stopping other accounts", async () => {
    const org = await makeOrg(db);
    await db.insert(connectors).values([
      { organizationId: org.id, kind: "bluesky", name: "B", status: "operational", config: {} },
      { organizationId: org.id, kind: "mastodon", name: "M", status: "operational", config: {} },
    ]);
    getAudience.mockImplementation(async (row: { kind: string }) => {
      if (row.kind === "bluesky") throw new Error("HTTP 502");
      return { followers: 3 };
    });
    const r = await collectAudience(db, { organizationId: org.id });
    expect(r.saved).toBe(1);
    expect(r.errors[0]).toContain("HTTP 502");
  });
});

describe("follower tracking errors", () => {
  it("says so when an account's credentials cannot be read", async () => {
    const org = await makeOrg(db);
    const [c] = await db.insert(connectors).values({ organizationId: org.id, kind: "mastodon", name: "M", status: "operational", config: { broken: true } }).returning();
    getAudience.mockResolvedValue({ followers: 1 });
    const realLoad = (await import("@/server/connectors/registry")).loadConnector;
    const spy = vi.spyOn(await import("@/server/connectors/registry"), "loadConnector").mockImplementation(async (d, o, id) =>
      id === c!.id ? { row: c! } : realLoad(d, o, id),
    );
    const r = await collectAudience(db, { organizationId: org.id });
    spy.mockRestore();
    expect(r.saved).toBe(0);
    expect(r.errors[0]).toContain("reconnect the account");
  });
});

describe("talk page", () => {
  it("briefs on everything since the previous brief", () => {
    const now = new Date("2026-12-26T12:00:00Z");
    expect(briefWindowDays(null, now)).toBe(1);
    expect(briefWindowDays(new Date("2026-12-26T09:00:00Z"), now)).toBe(1);
    expect(briefWindowDays(new Date("2026-12-22T11:00:00Z"), now)).toBe(5);
    expect(briefWindowDays(new Date("2025-01-01T00:00:00Z"), now)).toBe(30);
  });

  it("gives a brief as the CMO with follower numbers, stores it, and falls back without AI", async () => {
    const org = await makeOrg(db, { name: "BriefCo" });
    const user = await makeUser(db, org.id);
    session = { user: { id: user.id }, organization: { id: org.id } };
    const [c] = await db.insert(connectors).values({ organizationId: org.id, kind: "bluesky", name: "B", status: "operational", config: {} }).returning();
    await db.insert(socialAudience).values({ organizationId: org.id, connectorId: c!.id, channel: "bluesky", account: "@brief.bsky.social", day: new Date().toISOString().slice(0, 10), followers: 42 });

    runAI.mockResolvedValue({ ok: true, data: "x", text: "Headline: all calm.", model: "m", provider: "p", costMicros: 0 });
    const r = await briefMe();
    expect(r.ok).toBe(true);
    const call = runAI.mock.calls[0]![1];
    expect(call.purpose).toBe("assistant.brief");
    expect(call.system).toContain("Chief Marketing Officer");
    expect(call.system).toContain("Needs you");
    expect(call.prompt).toContain("@brief.bsky.social: 42 followers");
    expect(call.prompt).toContain("last 24 hours");
    const saved = await db.select().from(assistantMessages).where(eq(assistantMessages.userId, user.id));
    expect(saved.map((m) => [m.role, (m.meta as { kind?: string }).kind])).toEqual([
      ["user", "brief_request"],
      ["assistant", "brief"],
    ]);

    runAI.mockResolvedValue({ ok: false, message: "budget reached", costMicros: 0 });
    const r2 = await briefMe();
    expect(r2.ok && r2.assistant.content).toContain("Audience");
    expect(r2.ok && (r2.assistant.meta as { mode: string }).mode).toBe("template");
  });

  it("falls back to the summary when the AI call throws", async () => {
    const org = await makeOrg(db);
    const user = await makeUser(db, org.id);
    session = { user: { id: user.id }, organization: { id: org.id } };
    runAI.mockRejectedValue(new Error("Unsupported state or unable to authenticate data"));
    const r = await briefMe();
    expect(r.ok).toBe(true);
    expect(r.ok && (r.assistant.meta as { note: string }).note).toContain("unable to authenticate");
  });

  it("splits a brief into labelled sections and lists", () => {
    const blocks = parseRich(
      ["**Headline**: All calm.", "What happened: We posted twice.", "- post #1", "- post #2", "", "Waiting or blocked", "- worker down", "Plain closing line."].join("\n"),
    );
    expect(blocks.map((b) => b.title)).toEqual(["Headline", "What happened", "Waiting or blocked"]);
    expect(blocks[1]!.items).toEqual([
      { li: false, text: "We posted twice." },
      { li: true, text: "post #1" },
      { li: true, text: "post #2" },
    ]);
    expect(blocks[2]!.items.at(-1)).toEqual({ li: false, text: "Plain closing line." });
    expect(parseRich("Note: not a section")[0]).toEqual({ title: null, items: [{ li: false, text: "Note: not a section" }] });
  });

  it("turns replies into speakable chunks", () => {
    expect(speakable("**Headline**: see https://a.io/x\n# Next")).toBe("Headline: see link. Next");
    const chunks = speechChunks("One. Two is longer. Three!", 12);
    expect(chunks).toEqual(["One.", "Two is longer.", "Three!"]);
    expect(speechChunks("")).toEqual([]);
    // A short first piece so the voice starts soon; longer pieces after it.
    expect(speechChunks("Aa bb. Cc dd. Ee ff. Gg hh.", 14, 7)).toEqual(["Aa bb.", "Cc dd. Ee ff.", "Gg hh."]);
  });
});

describe("content agent applies the playbook", () => {
  it("schedules at the channel's hour and trims excess hashtags", async () => {
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id, { name: "Hashy", url: "", postsPerCycle: 4 });
    await db.insert(connectors).values({ organizationId: org.id, kind: "bluesky", name: "B", status: "operational", config: {} });
    let n = 0;
    runAI.mockImplementation(async (_db: Db, opts: { purpose: string; prompt: string }) => {
      n++;
      const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
      return { ok: true, data: `Post ${words[n % 6]} about ${opts.purpose} ${"z".repeat(n)} #One #Two #Three #Four #Five`, text: "", model: "m", provider: "p", costMicros: 0 };
    });
    await runContent(db, { organizationId: org.id, productId: product.id });
    const bluesky = runAI.mock.calls.find((c) => c[1].purpose === "write bluesky post");
    expect(bluesky?.[1].prompt).toContain("GROWTH PLAYBOOK FOR BLUESKY");
    const rows = await db.select().from(posts).where(eq(posts.productId, product.id));
    expect(rows.length).toBeGreaterThan(0);
    for (const p of rows) {
      const guide = PLATFORM_GUIDE[p.channel]!;
      expect(hashtagCount(p.body.replace(/\[\[image:\d+\]\]/g, ""))).toBeLessThanOrEqual(guide.hashtags.max);
      expect(p.scheduledAt!.getUTCHours()).toBe(guide.bestHoursUtc[0]);
    }
  });
});
