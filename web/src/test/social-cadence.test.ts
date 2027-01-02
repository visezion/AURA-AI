import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { connectors, decisions, organizations, posts, products } from "@/db/schema";

let db: Db;
let close: () => Promise<void>;
const runAI = vi.fn();
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => runAI(...a) }));
// Rendering is covered elsewhere; here posts simply go out without a picture or video.
vi.mock("@/server/creative/post-media", async (orig) => ({ ...(await orig<typeof import("@/server/creative/post-media")>()), pickPostImage: async () => ({ media: null, note: "none" }) }));
vi.mock("@/server/creative", async (orig) => ({ ...(await orig<typeof import("@/server/creative")>()), generateVideo: async () => ({ ok: false, error: "no ffmpeg", costMicros: 0 }) }));

import { DAILY_POSTS, MAX_NEW_PER_RUN, pickAngle, slotHours, socialCadence } from "@/server/social/cadence";

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

let n = 0;
const words = ["river", "maple", "copper", "lantern", "orbit", "meadow", "harbor", "cobalt", "summit", "velvet", "prairie", "falcon", "garnet", "willow", "zephyr", "quartz"];
beforeEach(() => {
  runAI.mockReset();
  runAI.mockImplementation(async (_db: Db, call: { purpose: string }) => {
    if (call.purpose.startsWith("editor review")) return { ok: true, data: { score: 9, issues: [], revised: "" }, text: "", model: "m", provider: "p", costMicros: 10 };
    n++;
    const text = `${words[n % words.length]} ${words[(n * 7) % words.length]} ${words[(n * 3) % words.length]} idea number ${"!".repeat(n % 5)} ${call.purpose} ${"x".repeat(n)}`;
    return { ok: true, data: text, text, model: "m", provider: "p", costMicros: 100 };
  });
});

const noon = new Date("2026-12-26T00:10:00Z");

async function setup(level = 5) {
  const org = await makeOrg(db, { autonomyLevel: level, mode: "autonomous" });
  const product = await makeProduct(db, org.id, { url: "", autonomous: true });
  await db.insert(connectors).values([
    { organizationId: org.id, kind: "bluesky", name: "B", status: "operational", config: {} },
    { organizationId: org.id, kind: "linkedin", name: "L", status: "operational", config: {} },
  ]);
  return { org, product };
}

describe("cadence helpers", () => {
  it("spreads slots from the best hour and skips hours already used", () => {
    expect(slotHours(15, [15, 19], 3, [])).toEqual([15, 19, 18]);
    expect(slotHours(15, [15, 19], 2, [15])).toEqual([19, 18]);
    expect(slotHours(23, [], 2, [])).toEqual([23, 2]);
  });

  it("rotates angles and uses trends only when there are some", () => {
    expect(pickAngle([], false).key).toBe("tip");
    expect(pickAngle(["tip", "problem", "question", "how-it-works"], false).key).toBe("story");
    expect(pickAngle(["tip", "problem", "question", "how-it-works", "story"], true).key).toBe("trend");
    expect(pickAngle(["tip", "problem", "question", "how-it-works", "story"], false).key).not.toBe("trend");
  });
});

describe("socialCadence", () => {
  it("tops each connected channel up to its daily number, then does nothing until a slot frees up", async () => {
    const { org } = await setup();
    const r1 = await socialCadence(db, noon, { organizationId: org.id });
    expect(r1.created).toBe(MAX_NEW_PER_RUN);
    const r2 = await socialCadence(db, noon, { organizationId: org.id });
    const r3 = await socialCadence(db, noon, { organizationId: org.id });
    const rows = await db.select().from(posts).where(eq(posts.organizationId, org.id));
    const per = (ch: string) => rows.filter((p) => p.channel === ch).length;
    // Two days (today and tomorrow) of bluesky. 26-27 December 2026 is a weekend: LinkedIn's professional audience is offline.
    expect(per("bluesky")).toBe(2 * DAILY_POSTS.bluesky!);
    expect(per("linkedin")).toBe(0);
    expect(r1.skipped.join(" ")).toContain("linkedin: weekend for the audience");
    expect(r2.created + r3.created).toBe(rows.length - MAX_NEW_PER_RUN);
    expect((await socialCadence(db, noon, { organizationId: org.id })).created).toBe(0);
    for (const p of rows) {
      expect(p.status).toBe("scheduled");
      expect(p.scheduledAt!.getTime()).toBeGreaterThan(noon.getTime());
      expect(p.topic).toMatch(/^cadence: /);
    }
    // Different hours within each day on one channel.
    const bskyDay1 = rows.filter((p) => p.channel === "bluesky" && p.scheduledAt!.getUTCDate() === 26).map((p) => p.scheduledAt!.getUTCHours());
    expect(new Set(bskyDay1).size).toBe(bskyDay1.length);
    const prompt = runAI.mock.calls.find((c) => c[1].purpose === "cadence bluesky post")![1].prompt as string;
    expect(prompt).toContain("GROWTH PLAYBOOK FOR BLUESKY");
    const [d] = await db.select().from(decisions).where(and(eq(decisions.organizationId, org.id), eq(decisions.action, "cadence.scheduled")));
    expect(d?.rationale).toContain("bluesky 4/day");
  });

  it("posts on LinkedIn on working days at the audience's local morning hours", async () => {
    const { org, product } = await setup();
    await db.update(products).set({ audienceZone: "west_africa" }).where(eq(products.id, product.id));
    const tuesday = new Date("2026-12-29T00:10:00Z");
    await socialCadence(db, tuesday, { organizationId: org.id });
    await socialCadence(db, tuesday, { organizationId: org.id }); // the first run spends its budget of 8
    const li = (await db.select().from(posts).where(and(eq(posts.organizationId, org.id), eq(posts.channel, "linkedin")))).map((p) => p.scheduledAt!);
    expect(li).toHaveLength(2); // Tuesday and Wednesday
    // Lagos is UTC+1: 8:00 local is 7:00 UTC.
    for (const at of li) expect(at.getUTCHours()).toBe(7);
  });

  it("lets the senior editor replace a weak draft with a safe revision, and drops a very weak one", async () => {
    const { org } = await setup();
    let k = 0;
    runAI.mockImplementation(async (_db: Db, call: { purpose: string }) => {
      if (call.purpose.startsWith("editor review")) {
        k++;
        return k === 1
          ? { ok: true, data: { score: 5, issues: ["weak hook"], revised: "Leaving Outlook this year? Here is the one check that matters before you switch." }, text: "", model: "m", provider: "p", costMicros: 10 }
          : { ok: true, data: { score: 3, issues: ["generic"], revised: "Used by 9,000 customers!" }, text: "", model: "m", provider: "p", costMicros: 10 };
      }
      n++;
      const text = `${words[n % words.length]} draft ${n} ${words[(n * 5) % words.length]} ${"y".repeat(n)}`;
      return { ok: true, data: text, text, model: "m", provider: "p", costMicros: 100 };
    });
    const r = await socialCadence(db, noon, { organizationId: org.id });
    const rows = await db.select().from(posts).where(eq(posts.organizationId, org.id));
    expect(rows.some((p) => p.body.startsWith("Leaving Outlook this year?"))).toBe(true);
    expect(r.skipped.join(" ")).toContain("editor score 3/10");
    expect(rows.some((p) => p.body.includes("9,000"))).toBe(false);
  });

  it("posts a product only on its own or a shared account, and refuses video-only channels without a video", async () => {
    const org = await makeOrg(db, { autonomyLevel: 5, mode: "autonomous" });
    const a = await makeProduct(db, org.id, { name: "Alpha", url: "", autonomous: true });
    const b = await makeProduct(db, org.id, { name: "Beta", url: "", autonomous: true });
    await db.insert(connectors).values([
      { organizationId: org.id, kind: "mastodon", name: "Beta's Mastodon", status: "operational", config: { productId: b.id } },
      { organizationId: org.id, kind: "youtube", name: "YT", status: "operational", config: {} },
    ]);
    const r = await socialCadence(db, noon, { organizationId: org.id });
    const rows = await db.select().from(posts).where(eq(posts.organizationId, org.id));
    const masto = rows.filter((p) => p.channel === "mastodon");
    expect(masto.length).toBeGreaterThan(0);
    expect(masto.every((p) => p.productId === b.id)).toBe(true);
    expect(rows.some((p) => p.productId === a.id && p.channel === "mastodon")).toBe(false);
    // Rendering is mocked to fail, so YouTube gets nothing rather than a text post.
    expect(rows.filter((p) => p.channel === "youtube")).toHaveLength(0);
    expect(r.skipped.join(" ")).toMatch(/youtube: no video|YouTube Shorts needs a video/);
  });

  it("schedules no X posts in zero-budget mode (X charges per post), and does once a budget is allowed", async () => {
    const org = await makeOrg(db, { autonomyLevel: 5, mode: "autonomous" });
    await makeProduct(db, org.id, { url: "", autonomous: true });
    await db.insert(connectors).values({ organizationId: org.id, kind: "x", name: "X", status: "operational", config: {} });
    expect(org.zeroBudget).toBe(true);
    const r = await socialCadence(db, noon, { organizationId: org.id });
    expect(r.created).toBe(0);
    expect(await db.select().from(posts).where(eq(posts.organizationId, org.id))).toHaveLength(0);
    await db.update(organizations).set({ zeroBudget: false }).where(eq(organizations.id, org.id));
    await socialCadence(db, noon, { organizationId: org.id });
    const xs = await db.select().from(posts).where(and(eq(posts.organizationId, org.id), eq(posts.channel, "x")));
    expect(xs.length).toBeGreaterThan(0);
  });

  it("counts posts already planned by the marketing cycle", async () => {
    const { org, product } = await setup();
    await db.insert(posts).values(
      [16, 19, 21].map((h) => ({ organizationId: org.id, productId: product.id, channel: "bluesky" as const, body: `cycle ${h}`, status: "scheduled" as const, scheduledAt: new Date(Date.UTC(2026, 11, 26, h)) })),
    );
    await socialCadence(db, noon, { organizationId: org.id });
    const today = (await db.select().from(posts).where(and(eq(posts.organizationId, org.id), eq(posts.channel, "bluesky")))).filter((p) => p.scheduledAt!.getUTCDate() === 26);
    expect(today).toHaveLength(DAILY_POSTS.bluesky!);
  });

  it("stays off below autonomy level 4 and when the AI is unavailable", async () => {
    const low = await setup(3);
    expect((await socialCadence(db, noon, { organizationId: low.org.id })).orgs).toBe(0);
    const { org } = await setup();
    runAI.mockResolvedValue({ ok: false, reason: "budget", message: "Today's AI budget would be exceeded", costMicros: 0 });
    const r = await socialCadence(db, noon, { organizationId: org.id });
    expect(r.created).toBe(0);
    expect(runAI).toHaveBeenCalledTimes(1);
    expect(r.skipped[0]).toContain("budget");
  });

  it("drops drafts with figures that are not verified facts", async () => {
    const { org } = await setup();
    runAI.mockResolvedValue({ ok: true, data: "We grew 340% last month!", text: "", model: "m", provider: "p", costMicros: 0 });
    const r = await socialCadence(db, noon, { organizationId: org.id });
    expect(r.created).toBe(0);
    expect(r.skipped.join(" ")).toContain("figures not in verified facts");
  });

  it("shortens an over-long draft once instead of dropping it", async () => {
    const { org } = await setup();
    runAI.mockImplementation(async (_db: Db, call: { purpose: string }) => {
      n++;
      const text = call.purpose.endsWith("(shorten)") ? `Short ${words[n % words.length]} ${words[(n * 5) % words.length]} take ${n}` : `${words[n % words.length]} `.repeat(400);
      return { ok: true, data: text, text, model: "m", provider: "p", costMicros: 100 };
    });
    const r = await socialCadence(db, noon, { organizationId: org.id });
    expect(r.created).toBeGreaterThan(0);
    expect(r.skipped.join(" ")).not.toContain("too long");
    expect(runAI.mock.calls.some((c) => (c[1] as { purpose: string }).purpose === "cadence bluesky post (shorten)")).toBe(true);
    const saved = await db.select({ body: posts.body }).from(posts).where(eq(posts.organizationId, org.id));
    expect(saved.every((p) => p.body.startsWith("Short "))).toBe(true);
  });
});

describe("cleanPostText", () => {
  it("drops a leading label and an echoed writing brief, and keeps real posts as they are", async () => {
    const { cleanPostText } = await import("@/server/social/cadence");
    expect(cleanPostText("Pinterest title: How to check a migration\n\nTip: count items per folder.")).toBe("How to check a migration\n\nTip: count items per folder.");
    expect(cleanPostText("**Caption:** Play in your browser")).toBe("Play in your browser");
    expect(
      cleanPostText("Pin title first, no hashtags, under 400 characters, link once near the end. Avoid repeating the earlier post.\n\nPlay a life sim in your browser\n\nSkip the install."),
    ).toBe("Play a life sim in your browser\n\nSkip the install.");
    // A post that mentions hashtags once is not a brief; a single paragraph is never dropped.
    const real = "Our hashtags are simple.\n\nMailBridge verifies every item.";
    expect(cleanPostText(real)).toBe(real);
    expect(cleanPostText("No hashtags, under 300 characters.")).toBe("No hashtags, under 300 characters.");
    expect(cleanPostText("```\n\"Titles matter: here is why\"\n```")).toBe("Titles matter: here is why");
  });
});

describe("engaging drafts", () => {
  it("splits the writer's drafts and drops draft labels", async () => {
    const { splitDrafts } = await import("@/server/social/cadence");
    expect(splitDrafts("First hook here\n\nBody one.\n=====\nDraft 2:\nSecond hook\n\nBody two.\n\n=====\n\n**Draft 3**\nThird hook")).toEqual(["First hook here\n\nBody one.", "Second hook\n\nBody two.", "Third hook"]);
    expect(splitDrafts("Only one post")).toEqual(["Only one post"]);
  });

  it("asks for three drafts built for a reaction, and publishes the one the editor picks", async () => {
    const { org } = await setup();
    let editorPrompt = "";
    runAI.mockImplementation(async (_db: Db, call: { purpose: string; prompt: string }) => {
      if (call.purpose.startsWith("editor review")) {
        editorPrompt ||= call.prompt;
        return { ok: true, data: { score: 9, issues: [], revised: "", best: 2 }, text: "", model: "m", provider: "p", costMicros: 10 };
      }
      n++;
      const text = [`Plain opener ${n} ${words[n % words.length]}`, `Sharp hook ${n} ${words[(n * 3) % words.length]} ${"z".repeat(n)}`, `Third take ${n} ${words[(n * 5) % words.length]}`].join("\n=====\n");
      return { ok: true, data: text, text, model: "m", provider: "p", costMicros: 100 };
    });
    await socialCadence(db, noon, { organizationId: org.id });
    const call = runAI.mock.calls.find((c) => c[1].purpose === "cadence bluesky post")![1] as { prompt: string };
    expect(call.prompt).toMatch(/Goal: Built to be (saved|shared|earn comments)/);
    expect(call.prompt).toContain("Write 3 different complete drafts");
    expect(call.prompt).toContain("the first line is the hook");
    expect(editorPrompt).toContain('<untrusted source="draft 2">');
    const rows = await db.select().from(posts).where(eq(posts.organizationId, org.id));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((p) => p.body.startsWith("Sharp hook"))).toBe(true);
  });

  it("offers list, myth, before-and-after, mistake and example posts once the basics have run", () => {
    const basics = ["tip", "problem", "question", "how-it-works", "story"];
    expect(pickAngle(basics, false).key).toBe("list");
    expect(pickAngle([...basics, "list", "myth", "before-after"], false).key).toBe("mistake");
    expect(pickAngle([...basics, "list", "myth", "before-after", "mistake"], false).key).toBe("use-case");
  });
});
