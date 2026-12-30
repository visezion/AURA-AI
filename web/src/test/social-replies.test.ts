import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

const m = vi.hoisted(() => ({ runAI: vi.fn() }));
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => m.runAI(...a) }));

import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { connectors, decisions, orgPolicies, organizations, posts, socialComments } from "@/db/schema";
import { encryptSecret } from "@/server/crypto";
import { createBlueskyConnector } from "@/server/connectors/bluesky";
import { createFacebookConnector, exchangeForPageToken } from "@/server/connectors/facebook";
import { createGoogleBusinessConnector, reviewText } from "@/server/connectors/google-business";
import { createThreadsConnector } from "@/server/connectors/threads";
import { createYouTubeConnector } from "@/server/connectors/youtube";
import { checkReplyText, permissionHint, socialReplies } from "@/server/social/replies";
import { mergeIntoExisting, readSecrets } from "@/server/connectors/registry";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await createTestDb()));
afterAll(async () => close());
beforeEach(() => {
  m.runAI.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
type Call = { url: string; init: RequestInit };
function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: RequestInit) => {
      const c = { url: String(url), init: init ?? {} };
      calls.push(c);
      return handler(c.url, c.init);
    }),
  );
  return calls;
}
const bodyJson = (c: Call) => JSON.parse(c.init.body as string) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON bodies are inspected freely in tests
const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const since = new Date(Date.now() - 72 * 3_600_000);

describe("reply checks", () => {
  const o = { channel: "youtube", productUrl: "https://mailbridge.example.com/pricing", recent: ["Thanks so much for watching!"] };
  it("passes a normal reply and the product's own link", () => {
    expect(checkReplyText("Glad it helped! You can try it at https://mailbridge.example.com", o)).toEqual({ ok: true, text: "Glad it helped! You can try it at https://mailbridge.example.com" });
  });
  it("refuses other links, contact details, hashtags, tags and repeats", () => {
    expect(checkReplyText("See https://evil.example/x", o)).toMatchObject({ ok: false, why: expect.stringContaining("link") });
    expect(checkReplyText("Write to me at someone@example.com", o)).toMatchObject({ ok: false, why: expect.stringContaining("email") });
    expect(checkReplyText("Call +1 (555) 123-4567 today", o)).toMatchObject({ ok: false, why: expect.stringContaining("phone") });
    expect(checkReplyText("Great question #news", o)).toMatchObject({ ok: false, why: expect.stringContaining("hashtag") });
    expect(checkReplyText("Ask @someone about it", o)).toMatchObject({ ok: false, why: expect.stringContaining("tags") });
    expect(checkReplyText("Thanks so much for watching", o)).toMatchObject({ ok: false, why: expect.stringContaining("repeats") });
    expect(checkReplyText("x".repeat(300), { ...o, channel: "bluesky" })).toMatchObject({ ok: false, why: expect.stringContaining("290") });
  });
  it("names the exact permission to add when a platform refuses", () => {
    expect(permissionHint("youtube", new Error("YouTube refused: insufficient permissions."))).toContain("youtube.force-ssl");
    expect(permissionHint("facebook", new Error("Facebook refused: (#10) requires pages_read_engagement"))).toContain("pages_manage_engagement");
    expect(permissionHint("threads", new Error("Threads refused: not permitted"))).toContain("threads_manage_replies");
    expect(permissionHint("bluesky", new Error("Bluesky is unavailable (HTTP 503)."))).toBe("Bluesky is unavailable (HTTP 503).");
  });
});

describe("platform comments", () => {
  it("YouTube: reads others' new top-level comments and replies under them", async () => {
    const calls = stubFetch((url, init) => {
      if (url.includes("/channels?")) return json({ items: [{ id: "UCme", snippet: { title: "Me" } }] });
      if (url.includes("/commentThreads?"))
        return json({
          items: [
            { id: "t1", snippet: { videoId: "v1", topLevelComment: { id: "c1", snippet: { authorDisplayName: "Ann", authorChannelId: { value: "UCann" }, textOriginal: "How was this made?", publishedAt: ago(1) } } } },
            { id: "t2", snippet: { videoId: "v1", topLevelComment: { id: "c2", snippet: { authorDisplayName: "Me", authorChannelId: { value: "UCme" }, textOriginal: "Pinned", publishedAt: ago(1) } } } },
            { id: "t3", snippet: { videoId: "v1", topLevelComment: { id: "c3", snippet: { authorDisplayName: "Old", authorChannelId: { value: "UCo" }, textOriginal: "Old one", publishedAt: ago(200) } } } },
          ],
        });
      if (url.includes("/comments?part=snippet") && init.method === "POST") return json({ id: "r1" });
      return json({}, 404);
    });
    const yt = createYouTubeConnector({ clientId: "c", clientSecret: "s", refreshToken: "r", accessToken: "a", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    const list = await yt.listComments!({ posts: [], since });
    expect(list.map((c) => [c.externalId, c.author, c.postExternalId])).toEqual([["c1", "Ann", "v1"]]);
    expect(calls.find((c) => c.url.includes("commentThreads"))!.url).toContain("allThreadsRelatedToChannelId=UCme");
    const r = await yt.replyToComment!(list[0]!, "With a free voice and our own cards.");
    expect(r.externalId).toBe("r1");
    expect(bodyJson(calls.at(-1)!)).toEqual({ snippet: { parentId: "c1", textOriginal: "With a free voice and our own cards." } });
  });

  it("Facebook: skips the Page's own comments and replies under the comment", async () => {
    const calls = stubFetch((url) => {
      if (url.includes("/p1/comments?"))
        return json({ data: [
          { id: "p1_c1", from: { id: "u1", name: "Bola" }, message: "Is it free?", created_time: ago(2) },
          { id: "p1_c2", from: { id: "PAGE", name: "Page" }, message: "Thanks!", created_time: ago(1) },
        ] });
      if (url.endsWith("/p1_c1/comments")) return json({ id: "p1_r1" });
      return json({}, 404);
    });
    const fb = createFacebookConnector({ pageId: "PAGE", pageToken: "tok" });
    const list = await fb.listComments!({ posts: ["p1"], since });
    expect(list.map((c) => c.externalId)).toEqual(["p1_c1"]);
    await fb.replyToComment!(list[0]!, "Yes, it is free to start.");
    expect(new URLSearchParams(calls.at(-1)!.init.body as string).get("message")).toBe("Yes, it is free to start.");
  });

  it("Threads: replies are a text post with reply_to_id", async () => {
    const calls = stubFetch((url) => {
      if (url.includes("/me?fields=id,username")) return json({ id: "1", username: "me" });
      if (url.includes("/t1/replies?")) return json({ data: [{ id: "rp1", text: "Source?", username: "kim", timestamp: ago(1) }, { id: "rp2", text: "mine", username: "me", timestamp: ago(1) }] });
      if (url.endsWith("/me/threads")) return json({ id: "cont1" });
      if (url.endsWith("/me/threads_publish")) return json({ id: "pub1" });
      return json({}, 404);
    });
    const th = createThreadsConnector({ accessToken: "tok", refreshedAt: new Date().toISOString() });
    const list = await th.listComments!({ posts: ["t1"], since });
    expect(list.map((c) => c.author)).toEqual(["@kim"]);
    expect((await th.replyToComment!(list[0]!, "BBC and NPR, linked in the post.")).externalId).toBe("pub1");
    const create = new URLSearchParams(calls.find((c) => c.url.endsWith("/me/threads"))!.init.body as string);
    expect(create.get("reply_to_id")).toBe("rp1");
    expect(create.get("media_type")).toBe("TEXT");
  });

  it("Bluesky: reads replies and mentions, and replies with the thread's root and parent", async () => {
    const calls = stubFetch((url) => {
      if (url.includes("createSession")) return json({ accessJwt: "jwt", did: "did:me", handle: "me.bsky.social" });
      if (url.includes("listNotifications"))
        return json({ notifications: [
          { uri: "at://did:a/app.bsky.feed.post/1", cid: "cidA", reason: "reply", indexedAt: ago(1), author: { did: "did:a", handle: "ann.bsky.social" }, record: { text: "Nice!", createdAt: ago(1), reply: { root: { uri: "at://did:me/app.bsky.feed.post/0", cid: "cid0" }, parent: { uri: "at://did:me/app.bsky.feed.post/0", cid: "cid0" } } } },
          { uri: "at://did:b/app.bsky.feed.post/2", cid: "cidB", reason: "like", indexedAt: ago(1), author: { did: "did:b", handle: "b" }, record: { text: "x" } },
        ] });
      if (url.includes("createRecord")) return json({ uri: "at://did:me/app.bsky.feed.post/9" });
      return json({}, 404);
    });
    const bs = createBlueskyConnector({ service: "https://bsky.social", handle: "me.bsky.social", appPassword: "pw" });
    const list = await bs.listComments!({ posts: [], since });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "reply", author: "@ann.bsky.social", postExternalId: "at://did:me/app.bsky.feed.post/0" });
    await bs.replyToComment!(list[0]!, "Thank you!");
    const rec = bodyJson(calls.at(-1)!).record;
    expect(rec.reply).toEqual({ root: { uri: "at://did:me/app.bsky.feed.post/0", cid: "cid0" }, parent: { uri: "at://did:a/app.bsky.feed.post/1", cid: "cidA" } });
  });

  it("Google Business Profile: unanswered reviews only, reply with PUT", async () => {
    const calls = stubFetch((url) => {
      if (url.includes("/reviews?"))
        return json({ reviews: [
          { name: "accounts/1/locations/2/reviews/r1", reviewer: { displayName: "Tunde" }, starRating: "FIVE", comment: "(Translated by Google) Great service\n\n(Original)\nServicio genial", updateTime: ago(3) },
          { name: "accounts/1/locations/2/reviews/r2", reviewer: { displayName: "Ada" }, starRating: "FOUR", comment: "Good", updateTime: ago(3), reviewReply: { comment: "Thanks" } },
        ] });
      if (url.endsWith("/reviews/r1/reply")) return json({ comment: "ok" });
      return json({}, 404);
    });
    const gbp = createGoogleBusinessConnector({ clientId: "c", clientSecret: "s", refreshToken: "r", accessToken: "a", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), accountId: "1", locationId: "2" });
    const list = await gbp.listComments!({ posts: [], since });
    expect(list).toEqual([expect.objectContaining({ kind: "review", author: "Tunde", rating: 5, text: "Servicio genial" })]);
    await gbp.replyToComment!(list[0]!, "Gracias, Tunde!");
    expect(calls.at(-1)!.init.method).toBe("PUT");
    expect(reviewText("Plain review")).toBe("Plain review");
  });
});

describe("the hourly job", () => {
  async function setup(opts: { autonomy?: number } = {}) {
    const org = await makeOrg(db, { autonomyLevel: opts.autonomy ?? 5, mode: "autonomous", zeroBudget: true });
    const product = await makeProduct(db, org.id, { name: "MailBridge", url: "https://mailbridge.example.com" });
    const [conn] = await db
      .insert(connectors)
      .values({ organizationId: org.id, kind: "bluesky", name: "Bluesky", status: "operational", accountLabel: "@me.bsky.social", config: { handle: "me.bsky.social", productId: product.id }, encryptedSecret: encryptSecret(JSON.stringify({ appPassword: "pw" })) })
      .returning();
    await db.insert(posts).values({ organizationId: org.id, productId: product.id, channel: "bluesky", body: "MailBridge now syncs two inboxes.", status: "published", publishedAt: new Date(), externalId: "at://did:me/app.bsky.feed.post/0", connectorId: conn!.id });
    return { org, product, conn: conn! };
  }
  const note = (n: number, text: string, author = "ann") => ({
    uri: `at://did:${author}/app.bsky.feed.post/${n}`,
    cid: `cid${n}`,
    reason: "reply",
    indexedAt: ago(1),
    author: { did: `did:${author}`, handle: `${author}.bsky.social` },
    record: { text, createdAt: ago(1), reply: { root: { uri: "at://did:me/app.bsky.feed.post/0", cid: "cid0" }, parent: { uri: "at://did:me/app.bsky.feed.post/0", cid: "cid0" } } },
  });
  function bluesky(notifications: unknown[]) {
    return stubFetch((url) => {
      if (url.includes("createSession")) return json({ accessJwt: "jwt", did: "did:me", handle: "me.bsky.social" });
      if (url.includes("listNotifications")) return json({ notifications });
      if (url.includes("createRecord")) return json({ uri: `at://did:me/app.bsky.feed.post/r${Math.random().toString(36).slice(2)}` });
      return json({}, 404);
    });
  }
  const ai = (answers: { id: number | string; action: string; reason?: string; reply?: string }[]) => ({ ok: true, data: { answers: answers.map((a) => ({ reason: "r", reply: "", ...a })) }, text: "", model: "m", provider: "p", costMicros: 5 });

  it("replies, leaves and holds as the AI decides, after the fixed checks, and logs each reply", async () => {
    const { org, product } = await setup();
    const calls = bluesky([note(1, "Does it work with Gmail?"), note(2, "BUY FOLLOWERS cheap"), note(3, "I was charged twice, refund me"), note(4, "Love it", "bob")]);
    m.runAI.mockImplementation(async (_db: Db, call: { prompt: string; productId: number }) => {
      const rows = await db.select().from(socialComments).where(eq(socialComments.organizationId, org.id));
      const id = (t: string) => rows.find((r) => r.body === t)!.id;
      expect(call.productId).toBe(product.id);
      expect(call.prompt).toContain("MailBridge now syncs two inboxes.");
      return ai([
        { id: id("Does it work with Gmail?"), action: "reply", reply: "Yes, it works with Gmail." },
        { id: id("BUY FOLLOWERS cheap"), action: "skip", reason: "spam" },
        { id: id("I was charged twice, refund me"), action: "hold", reason: "billing", reply: "Sorry about that, we will look into it." },
        { id: id("Love it"), action: "reply", reply: "Thanks! See more at https://other.example" },
      ]);
    });
    const run = await socialReplies(db, new Date(), { organizationId: org.id });
    expect(run).toMatchObject({ read: 4, replied: 1, skipped: 1, held: 2 });
    const rows = await db.select().from(socialComments).where(eq(socialComments.organizationId, org.id));
    const by = (t: string) => rows.find((r) => r.body === t)!;
    expect(by("Does it work with Gmail?")).toMatchObject({ status: "replied", reply: "Yes, it works with Gmail.", productId: product.id });
    expect(by("BUY FOLLOWERS cheap").status).toBe("skipped");
    expect(by("I was charged twice, refund me")).toMatchObject({ status: "held", reply: "Sorry about that, we will look into it." });
    expect(by("Love it")).toMatchObject({ status: "held", reason: expect.stringContaining("link") });
    expect(calls.filter((c) => c.url.includes("createRecord"))).toHaveLength(1);
    const log = await db.select().from(decisions).where(and(eq(decisions.organizationId, org.id), eq(decisions.action, "social.reply")));
    expect(log).toHaveLength(1);

    // The next run reads the same comments again but answers nothing twice.
    m.runAI.mockReset();
    const again = await socialReplies(db, new Date(), { organizationId: org.id });
    expect(again).toMatchObject({ read: 0, replied: 0 });
    expect(m.runAI).not.toHaveBeenCalled();
    const [o] = await db.select().from(organizations).where(eq(organizations.id, org.id));
    expect(o!.socialReplies.checkedAt).toBeTruthy();
  });

  it("holds every reply when the policy asks for approval, and does nothing when switched off", async () => {
    const { org } = await setup();
    await db.insert(orgPolicies).values({ organizationId: org.id, category: "social_publishing", decision: "approval" });
    const calls = bluesky([note(11, "Is there a free plan?")]);
    m.runAI.mockImplementation(async () => {
      const [row] = await db.select().from(socialComments).where(eq(socialComments.organizationId, org.id));
      return ai([{ id: row!.id, action: "reply", reply: "Yes, there is a free plan." }]);
    });
    const run = await socialReplies(db, new Date(), { organizationId: org.id });
    expect(run).toMatchObject({ held: 1, replied: 0 });
    expect(calls.some((c) => c.url.includes("createRecord"))).toBe(false);
    const [row] = await db.select().from(socialComments).where(eq(socialComments.organizationId, org.id));
    expect(row).toMatchObject({ status: "held", reply: "Yes, there is a free plan.", reason: expect.stringContaining("approval") });

    const off = await setup();
    await db.update(organizations).set({ socialReplies: { enabled: false } }).where(eq(organizations.id, off.org.id));
    bluesky([note(12, "Hello?")]);
    expect(await socialReplies(db, new Date(), { organizationId: off.org.id })).toMatchObject({ orgs: 0, read: 0 });
  });

  it("keeps to the daily cap per account", async () => {
    const { org } = await setup();
    await db.update(organizations).set({ socialReplies: { perDay: 2 } }).where(eq(organizations.id, org.id));
    bluesky([note(21, "Question one?"), note(22, "Question two?"), note(23, "Question three?")]);
    m.runAI.mockImplementation(async (_db: Db, call: { prompt: string }) => {
      const rows = await db.select().from(socialComments).where(and(eq(socialComments.organizationId, org.id), eq(socialComments.status, "new")));
      const shown = rows.filter((r) => call.prompt.includes(r.body));
      return ai(shown.map((r) => ({ id: r.id, action: "reply", reply: `Answer to ${r.body.replace("?", "")}.` })));
    });
    const run = await socialReplies(db, new Date(), { organizationId: org.id });
    expect(run.replied).toBe(2);
    const waiting = await db.select().from(socialComments).where(and(eq(socialComments.organizationId, org.id), eq(socialComments.status, "new")));
    expect(waiting).toHaveLength(1);
  });

  it("holds the draft and names the permission when the platform refuses the reply", async () => {
    const { org } = await setup();
    stubFetch((url) => {
      if (url.includes("createSession")) return json({ accessJwt: "jwt", did: "did:me", handle: "me.bsky.social" });
      if (url.includes("listNotifications")) return json({ notifications: [note(31, "First?"), note(32, "Second?")] });
      if (url.includes("createRecord")) return json({ error: "Forbidden" }, 403);
      return json({}, 404);
    });
    m.runAI.mockImplementation(async () => {
      const rows = await db.select().from(socialComments).where(eq(socialComments.organizationId, org.id));
      return ai(rows.map((r) => ({ id: r.id, action: "reply", reply: `Thanks for asking about ${r.body.replace("?", "")}.` })));
    });
    const run = await socialReplies(db, new Date(), { organizationId: org.id });
    expect(run).toMatchObject({ replied: 0, failed: 1, held: 1 });
    const rows = await db.select().from(socialComments).where(eq(socialComments.organizationId, org.id));
    expect(rows.every((r) => r.status === "held" && r.reply.startsWith("Thanks"))).toBe(true);
    const [o] = await db.select().from(organizations).where(eq(organizations.id, org.id));
    expect(o!.socialReplies.notes?.[0]).toContain("Bluesky refused");
  });
});

describe("reconnecting an account", () => {
  it("updates the existing connection instead of adding a second one", async () => {
    const org = await makeOrg(db);
    const base = { organizationId: org.id, kind: "threads" as const, name: "Threads", status: "operational" as const, accountLabel: "@global_trend_feed" };
    const [old] = await db.insert(connectors).values({ ...base, config: {}, encryptedSecret: encryptSecret(JSON.stringify({ accessToken: "old" })) }).returning();
    const [other] = await db.insert(connectors).values({ ...base, accountLabel: "@someone_else", config: {}, encryptedSecret: encryptSecret("{}") }).returning();
    const [fresh] = await db.insert(connectors).values({ ...base, config: { connectedAt: "now" }, encryptedSecret: encryptSecret(JSON.stringify({ accessToken: "new" })) }).returning();
    expect(await mergeIntoExisting(db, org.id, fresh!.id)).toEqual({ id: old!.id, merged: true });
    const rows = await db.select().from(connectors).where(eq(connectors.organizationId, org.id));
    expect(rows.map((r) => r.id).sort()).toEqual([old!.id, other!.id].sort());
    const kept = rows.find((r) => r.id === old!.id)!;
    expect(readSecrets(kept).accessToken).toBe("new");
    expect(kept.config).toEqual({ connectedAt: "now" });
    // A different account stays separate.
    const [third] = await db.insert(connectors).values({ ...base, accountLabel: "@brand_new", config: {}, encryptedSecret: encryptSecret("{}") }).returning();
    expect(await mergeIntoExisting(db, org.id, third!.id)).toEqual({ id: third!.id, merged: false });
  });
});

describe("Facebook reconnect without the App secret", () => {
  const accounts = json({ data: [{ id: "PAGE", name: "Vicezion", access_token: "page-token", tasks: ["CREATE_CONTENT", "MODERATE"] }] });
  it("takes a long-lived token as it is", async () => {
    const calls = stubFetch((url) => (url.includes("debug_token") ? json({ data: { is_valid: true, expires_at: Math.floor(Date.now() / 1000) + 50 * 86_400 } }) : url.includes("/me/accounts") ? accounts.clone() : json({}, 404)));
    expect(await exchangeForPageToken({ appId: "app", userToken: "long" })).toEqual({ pageId: "PAGE", pageName: "Vicezion", pageToken: "page-token" });
    expect(calls.some((c) => c.url.includes("oauth/access_token"))).toBe(false);
  });
  it("refuses a short-lived token, which would stop working within hours", async () => {
    stubFetch((url) => (url.includes("debug_token") ? json({ data: { is_valid: true, expires_at: Math.floor(Date.now() / 1000) + 3600 } }) : json({}, 404)));
    await expect(exchangeForPageToken({ appId: "app", userToken: "short" })).rejects.toThrow(/short-lived/);
  });
});
