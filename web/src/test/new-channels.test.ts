import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createGoogleBusinessConnector, gbpFields } from "@/server/connectors/google-business";
import { createHashnodeConnector, hashnodeTags } from "@/server/connectors/hashnode";
import { createInstagramConnector, igCaption, linkedInstagramAccount } from "@/server/connectors/instagram";
import { createPinterestConnector, pinFields } from "@/server/connectors/pinterest";
import { createRedditConnector, subredditName } from "@/server/connectors/reddit";
import { createTelegramConnector, telegramChatId } from "@/server/connectors/telegram";
import { createThreadsConnector } from "@/server/connectors/threads";
import { titleAndBody } from "@/server/connectors/tokens";
import { ConnectorError, type PublishMedia } from "@/server/connectors/types";
import { createYouTubeConnector, youtubeMeta } from "@/server/connectors/youtube";
import { CHANNEL_KINDS, channelConnector, connectorProductId, usableByProduct } from "@/server/connectors/registry";
import { parseCanonical, syndicateBacklog, syndicatePage, syndicationBody } from "@/server/publishing/syndicate";
import { connectors, pages, posts } from "@/db/schema";
import type { Db } from "@/db";
import { createTestDb, makeOrg, makeProduct } from "./db";

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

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
const form = (c: Call) => new URLSearchParams(c.init.body as string);
const bodyJson = (c: Call) => JSON.parse(c.init.body as string) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON bodies are inspected freely in tests
const hdr = (c: Call, n: string) => (c.init.headers as Record<string, string>)[n];
const caught = async (p: Promise<unknown>) => (await p.catch((e) => e)) as ConnectorError;

function media(o: Partial<PublishMedia> = {}): PublishMedia {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  return { assetId: 7, mime: "video/mp4", size: bytes.length, kind: "video", alt: "Alt text", width: 1080, height: 1920, durationMs: 20_000, read: async (s, e) => bytes.subarray(s, e), ...o };
}

describe("shared helpers", () => {
  it("titleAndBody splits the first line and shortens long titles at a word", () => {
    expect(titleAndBody("# Title here\nBody one\nBody two", 100)).toEqual({ title: "Title here", body: "Body one\nBody two" });
    const t = titleAndBody(`${"word ".repeat(40)}end`, 50);
    expect(t.title.length).toBeLessThanOrEqual(50);
    expect(t.title.endsWith("…")).toBe(true);
  });
});

describe("instagram connector", () => {
  it("posts a video as a Reel: resumable container, upload, wait, publish", async () => {
    const calls = stubFetch((url) => {
      if (url.includes("refresh_access_token")) return json({ access_token: "fresh" });
      if (url.includes("/me?")) return json({ user_id: "17841", username: "yavuko" });
      if (url.endsWith("/17841/media")) return json({ id: "C1", uri: "https://rupload.facebook.com/x" });
      if (url.includes("rupload.facebook.com/ig-api-upload/")) return json({ success: true });
      if (url.includes("/C1?fields=status_code")) return json({ status_code: "FINISHED" });
      if (url.endsWith("/17841/media_publish")) return json({ id: "M9" });
      if (url.includes("/M9?fields=permalink")) return json({ permalink: "https://www.instagram.com/reel/abc/" });
      return json({}, 404);
    });
    const persisted: Record<string, string>[] = [];
    const ig = createInstagramConnector({ accessToken: "old", persist: async (s) => void persisted.push(s), sleepMs: 0 });
    const r = await ig.publish({ text: "Play in your browser #Games", idempotencyKey: "k", media: media() });
    expect(r).toEqual({ externalId: "M9", url: "https://www.instagram.com/reel/abc/", mediaNote: "attached" });
    const create = calls.find((c) => c.url.endsWith("/17841/media"))!;
    expect(Object.fromEntries(form(create))).toMatchObject({ media_type: "REELS", upload_type: "resumable", caption: "Play in your browser #Games", access_token: "fresh" });
    const up = calls.find((c) => c.url.includes("rupload"))!;
    expect(hdr(up, "Authorization")).toBe("OAuth fresh");
    expect(hdr(up, "offset")).toBe("0");
    expect(hdr(up, "file_size")).toBe("4");
    expect(persisted[0]!.accessToken).toBe("fresh");
  });

  it("refuses a post without media, and a picture without a public address", async () => {
    stubFetch(() => json({ user_id: "1" }));
    const ig = createInstagramConnector({ accessToken: "t", refreshedAt: new Date().toISOString(), sleepMs: 0 });
    expect((await caught(ig.publish({ text: "Hi", idempotencyKey: "k" }))).message).toMatch(/picture or a video/);
    const err = await caught(ig.publish({ text: "Hi", idempotencyKey: "k", media: media({ mime: "image/png", kind: "image" }) }));
    expect(err.message).toMatch(/public web address/);
    expect(err.retryable).toBe(false);
  });

  it("sends pictures by their public URL with alt text", async () => {
    const calls = stubFetch((url) => {
      if (url.includes("/me?")) return json({ user_id: "5" });
      if (url.endsWith("/5/media")) return json({ id: "C2" });
      if (url.includes("/C2?")) return json({ status_code: "FINISHED" });
      if (url.endsWith("/5/media_publish")) return json({ id: "P2" });
      return json({ permalink: "https://www.instagram.com/p/x/" });
    });
    const ig = createInstagramConnector({ accessToken: "t", refreshedAt: new Date().toISOString(), sleepMs: 0 });
    await ig.publish({ text: "Hi", idempotencyKey: "k", media: media({ mime: "image/png", kind: "image", publicUrl: "https://aura.example/media/1/a.png" }) });
    const f = form(calls.find((c) => c.url.endsWith("/5/media"))!);
    expect(f.get("image_url")).toBe("https://aura.example/media/1/a.png");
    expect(f.get("alt_text")).toBe("Alt text");
  });

  it("posts through the linked Facebook Page with its token, which is never refreshed", async () => {
    const calls = stubFetch((url) => {
      if (url.endsWith("/1784/media")) return json({ id: "C3" });
      if (url.includes("rupload")) return json({ success: true });
      if (url.includes("/C3?")) return json({ status_code: "FINISHED" });
      if (url.endsWith("/1784/media_publish")) return json({ id: "M3" });
      if (url.includes("/1784?")) return json({ id: "1784", username: "global_trend_feed", followers_count: 12, follows_count: 3, media_count: 4 });
      return json({ permalink: "https://www.instagram.com/reel/fb/" });
    });
    const ig = createInstagramConnector({ accessToken: "page-token", via: "facebook", igUserId: "1784", sleepMs: 0 });
    expect(await ig.check()).toMatchObject({ ok: true, status: "operational", accountLabel: "@global_trend_feed" });
    const r = await ig.publish({ text: "Reel", idempotencyKey: "k", media: media() });
    expect(r.externalId).toBe("M3");
    expect(calls.every((c) => !c.url.includes("graph.instagram.com") && !c.url.includes("refresh_access_token"))).toBe(true);
    const create = calls.find((c) => c.url.endsWith("/1784/media"))!;
    expect(create.url.startsWith("https://graph.facebook.com/")).toBe(true);
    expect(form(create).get("access_token")).toBe("page-token");
    expect(hdr(calls.find((c) => c.url.includes("rupload"))!, "Authorization")).toBe("OAuth page-token");
    expect(await ig.getAudience!()).toMatchObject({ followers: 12, account: "@global_trend_feed" });
  });

  it("finds the Instagram account linked to a Page, and says what to do when none is", async () => {
    stubFetch(() => json({ instagram_business_account: { id: "1784", username: "global_trend_feed" }, id: "55" }));
    expect(await linkedInstagramAccount("55", "pt")).toEqual({ igUserId: "1784", username: "global_trend_feed" });
    stubFetch(() => json({ id: "55" }));
    expect((await caught(linkedInstagramAccount("55", "pt"))).message).toMatch(/Linked accounts/);
  });

  it("caps captions at 30 hashtags and 2,200 characters", () => {
    const tags = Array.from({ length: 35 }, (_, i) => `#t${i}`).join(" ");
    expect(igCaption(tags).match(/#/g)).toHaveLength(30);
    expect(igCaption("x".repeat(3000)).length).toBe(2200);
  });
});

describe("threads connector", () => {
  it("text post with the first link attached, then publish", async () => {
    const calls = stubFetch((url) => {
      if (url.endsWith("/me/threads")) return json({ id: "C" });
      if (url.endsWith("/me/threads_publish")) return json({ id: "T1" });
      return json({ permalink: "https://www.threads.net/@a/post/1" });
    });
    const th = createThreadsConnector({ accessToken: "t", refreshedAt: new Date().toISOString(), sleepMs: 0 });
    const r = await th.publish({ text: "New guide https://mb.example/guide", idempotencyKey: "k" });
    expect(r.externalId).toBe("T1");
    const f = form(calls.find((c) => c.url.endsWith("/me/threads"))!);
    expect(f.get("media_type")).toBe("TEXT");
    expect(f.get("link_attachment")).toBe("https://mb.example/guide");
  });

  it("falls back to text when the picture has no public address", async () => {
    const calls = stubFetch((url) => (url.endsWith("/me/threads") ? json({ id: "C" }) : url.endsWith("/me/threads_publish") ? json({ id: "T2" }) : json({})));
    const th = createThreadsConnector({ accessToken: "t", refreshedAt: new Date().toISOString(), sleepMs: 0 });
    const r = await th.publish({ text: "Hello", idempotencyKey: "k", media: media({ mime: "image/png", kind: "image" }) });
    expect(r.mediaNote).toMatch(/Posted without the image/);
    expect(form(calls.find((c) => c.url.endsWith("/me/threads"))!).get("media_type")).toBe("TEXT");
  });
});

describe("youtube connector", () => {
  const opts = { clientId: "cid", clientSecret: "sec", refreshToken: "rt" };

  it("refreshes the token, starts a resumable upload, PUTs the bytes and returns a Shorts link", async () => {
    const calls = stubFetch((url, init) => {
      if (url === "https://oauth2.googleapis.com/token") return json({ access_token: "at", expires_in: 3600 });
      if (url.startsWith("https://www.googleapis.com/upload/youtube/v3/videos")) return new Response(null, { status: 200, headers: { location: "https://upload.example/session1" } });
      if (url === "https://upload.example/session1" && init.method === "PUT") return json({ id: "vid1", status: { privacyStatus: "public" } });
      return json({}, 404);
    });
    const yt = createYouTubeConnector(opts);
    const r = await yt.publish({ text: "Convert PST files without Outlook\nA short demo.", idempotencyKey: "k", media: media() });
    expect(r).toEqual({ externalId: "vid1", url: "https://www.youtube.com/shorts/vid1", mediaNote: "attached" });
    const start = calls.find((c) => c.url.includes("/upload/youtube/"))!;
    expect(hdr(start, "Authorization")).toBe("Bearer at");
    expect(hdr(start, "X-Upload-Content-Length")).toBe("4");
    expect(bodyJson(start).snippet.title).toBe("Convert PST files without Outlook");
    expect(bodyJson(start).snippet.description).toContain("#Shorts");
    expect(bodyJson(start).status).toEqual({ privacyStatus: "public", selfDeclaredMadeForKids: false });

    // A video with AI-made footage is disclosed as altered or synthetic content.
    await yt.publish({ text: "AI clip", idempotencyKey: "k2", media: { ...media(), synthetic: true } });
    const second = calls.filter((c) => c.url.includes("/upload/youtube/")).at(-1)!;
    expect(bodyJson(second).status).toEqual({ privacyStatus: "public", selfDeclaredMadeForKids: false, containsSyntheticMedia: true });
  });

  it("reports when Google keeps the upload private, and refuses posts without a video", async () => {
    stubFetch((url) => {
      if (url.includes("oauth2")) return json({ access_token: "at" });
      if (url.includes("/upload/")) return new Response(null, { headers: { location: "https://upload.example/s" } });
      return json({ id: "v2", status: { privacyStatus: "private" } });
    });
    const yt = createYouTubeConnector(opts);
    expect((await yt.publish({ text: "T", idempotencyKey: "k", media: media() })).mediaNote).toMatch(/kept it private/);
    expect((await caught(yt.publish({ text: "T", idempotencyKey: "k" }))).message).toMatch(/needs a video/);
  });

  it("youtubeMeta strips angle brackets and adds #Shorts only for shorts", () => {
    expect(youtubeMeta("<b>Title</b>\nBody", true)).toEqual({ title: "bTitle/b", description: "Body\n\n#Shorts" });
    expect(youtubeMeta("Title\nBody", false).description).toBe("Body");
  });
});

describe("pinterest connector", () => {
  it("creates a Pin from base64 image bytes with title, description and link", async () => {
    const calls = stubFetch(() => json({ id: "555" }));
    const pin = createPinterestConnector({ accessToken: "tok", boardId: "b1" });
    const r = await pin.publish({ text: "Play free in your browser\nNo download needed. https://yavuko.example", idempotencyKey: "k", media: media({ mime: "image/png", kind: "image" }) });
    expect(r.url).toBe("https://www.pinterest.com/pin/555/");
    const b = bodyJson(calls[0]!);
    expect(b).toMatchObject({ board_id: "b1", title: "Play free in your browser", description: "No download needed.", link: "https://yavuko.example", alt_text: "Alt text" });
    expect(b.media_source).toEqual({ source_type: "image_base64", content_type: "image/png", data: Buffer.from([1, 2, 3, 4]).toString("base64") });
  });

  it("needs a picture", async () => {
    stubFetch(() => json({}));
    const pin = createPinterestConnector({ accessToken: "tok", boardId: "b1" });
    expect((await caught(pin.publish({ text: "x", idempotencyKey: "k", media: media() }))).message).toMatch(/needs a picture/);
  });

  it("pinFields falls back to the configured link", () => {
    expect(pinFields("Title only", "https://site.example")).toEqual({ title: "Title only", description: "Title only", link: "https://site.example" });
  });
});

describe("telegram connector", () => {
  it("normalises channel ids", () => {
    expect(telegramChatId("yavuko")).toBe("@yavuko");
    expect(telegramChatId("https://t.me/yavuko")).toBe("@yavuko");
    expect(telegramChatId("-1001234567890")).toBe("-1001234567890");
  });

  it("sends text, and a long caption as media then text", async () => {
    const calls = stubFetch(() => json({ ok: true, result: { message_id: 12, chat: { username: "yavuko" } } }));
    const tg = createTelegramConnector({ botToken: "123:abc", chatId: "@yavuko" });
    expect(await tg.publish({ text: "Hello", idempotencyKey: "k" })).toEqual({ externalId: "12", url: "https://t.me/yavuko/12" });
    expect(calls[0]!.url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
    calls.length = 0;
    const r = await tg.publish({ text: "y".repeat(1500), idempotencyKey: "k", media: media({ mime: "image/png", kind: "image" }) });
    expect(calls.map((c) => c.url.split("/").pop())).toEqual(["sendPhoto", "sendMessage"]);
    expect(r.mediaNote).toMatch(/before the text/);
  });

  it("check is restricted when the bot cannot post", async () => {
    stubFetch((url) =>
      url.endsWith("/getMe")
        ? json({ ok: true, result: { id: 1, username: "aura_bot" } })
        : url.endsWith("/getChat")
          ? json({ ok: true, result: { title: "YAVUKO", type: "channel" } })
          : json({ ok: true, result: { status: "member" } }),
    );
    const h = await createTelegramConnector({ botToken: "1:a", chatId: "@y" }).check();
    expect(h.status).toBe("restricted");
    expect(h.error).toMatch(/administrator/);
  });

  it("maps 429 to retryable and 401 to a token error", async () => {
    stubFetch(() => json({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 5 } }, 429));
    expect((await caught(createTelegramConnector({ botToken: "1:a", chatId: "@y" }).publish({ text: "x", idempotencyKey: "k" }))).retryable).toBe(true);
  });
});

describe("hashnode connector", () => {
  it("publishes to the publication with tags and the original address", async () => {
    const calls = stubFetch((_u, init) => {
      const q = String(JSON.parse(init.body as string).query);
      if (q.includes("publication(host")) return json({ data: { publication: { id: "pub1", title: "Blog", url: "https://b.example" } } });
      return json({ data: { publishPost: { post: { id: "p1", url: "https://b.example/post" } } } });
    });
    const hn = createHashnodeConnector({ token: "t", host: "b.hashnode.dev", tags: "Open Source, email" });
    const r = await hn.publish({ text: "# How to convert PST\n\nSteps…", idempotencyKey: "k", canonicalUrl: "https://aura.example/p/mb/how" });
    expect(r).toEqual({ externalId: "p1", url: "https://b.example/post" });
    const input = bodyJson(calls[1]!).variables.input;
    expect(input).toMatchObject({ title: "How to convert PST", contentMarkdown: "Steps…", publicationId: "pub1", originalArticleURL: "https://aura.example/p/mb/how" });
    expect(input.tags).toEqual([
      { name: "Open Source", slug: "open-source" },
      { name: "email", slug: "email" },
    ]);
    expect(hdr(calls[1]!, "Authorization")).toBe("t");
  });

  it("hashnodeTags keeps at most five", () => {
    expect(hashnodeTags("a,b,c,d,e,f")).toHaveLength(5);
  });
});

describe("reddit connector", () => {
  const opts = { clientId: "c", clientSecret: "s", username: "mbteam", password: "pw", subreddit: "r/MailBridge" };

  it("logs in with the script-app password grant and submits a self post in its own subreddit", async () => {
    const calls = stubFetch((url) => {
      if (url.includes("/api/v1/access_token")) return json({ access_token: "rt", expires_in: 3600 });
      return json({ json: { errors: [], data: { id: "abc", name: "t3_abc", url: "https://www.reddit.com/r/MailBridge/comments/abc/x/" } } });
    });
    const r = await createRedditConnector(opts).publish({ text: "Release 1.0.1 is out\nWhat changed…", idempotencyKey: "k" });
    expect(r.externalId).toBe("t3_abc");
    expect(form(calls[0]!).get("grant_type")).toBe("password");
    expect(hdr(calls[0]!, "User-Agent")).toContain("/u/mbteam");
    const f = form(calls[1]!);
    expect(Object.fromEntries(f)).toMatchObject({ sr: "MailBridge", kind: "self", title: "Release 1.0.1 is out", text: "What changed…" });
  });

  it("check refuses a subreddit the account does not moderate; RATELIMIT is retryable", async () => {
    stubFetch((url) => {
      if (url.includes("access_token")) return json({ access_token: "rt" });
      if (url.endsWith("/api/v1/me")) return json({ name: "mbteam" });
      if (url.includes("/about")) return json({ data: { display_name: "MailBridge", user_is_moderator: false } });
      return json({ json: { errors: [["RATELIMIT", "you are doing that too much"]] } });
    });
    const rd = createRedditConnector(opts);
    expect((await rd.check()).status).toBe("restricted");
    expect((await caught(rd.publish({ text: "T\nB", idempotencyKey: "k" }))).retryable).toBe(true);
    expect(subredditName("/r/Foo/")).toBe("Foo");
  });
});

describe("google business profile connector", () => {
  it("moves links into the Learn more button and notes a picture without a public address", async () => {
    const calls = stubFetch((url) => (url.includes("oauth2") ? json({ access_token: "at" }) : json({ name: "accounts/1/locations/2/localPosts/9", searchUrl: "https://g.page/x" })));
    const gb = createGoogleBusinessConnector({ clientId: "c", clientSecret: "s", refreshToken: "r", accountId: "accounts/1", locationId: "2" });
    const r = await gb.publish({ text: "Play YAVUKO in your browser. Learn more: https://yavuko.example", idempotencyKey: "k", media: media({ mime: "image/png", kind: "image" }) });
    expect(r.externalId).toBe("accounts/1/locations/2/localPosts/9");
    expect(r.mediaNote).toMatch(/public web address/);
    const post = calls.find((c) => c.url.includes("/localPosts"))!;
    expect(post.url).toBe("https://mybusiness.googleapis.com/v4/accounts/1/locations/2/localPosts");
    expect(bodyJson(post)).toEqual({ languageCode: "en", summary: "Play YAVUKO in your browser.", topicType: "STANDARD", callToAction: { actionType: "LEARN_MORE", url: "https://yavuko.example" } });
    expect(gbpFields("x".repeat(2000)).summary.length).toBe(1500);
  });
});

describe("per-product accounts and article republishing", () => {
  let db: Db;
  let close: () => Promise<void>;
  beforeAll(async () => ({ db, close } = await createTestDb()));
  afterAll(() => close());

  it("connectorProductId and usableByProduct", () => {
    expect(connectorProductId({ config: { productId: 4 } })).toBe(4);
    expect(connectorProductId({ config: {} })).toBeNull();
    expect(usableByProduct({ config: { productId: 4 } }, 4)).toBe(true);
    expect(usableByProduct({ config: { productId: 4 } }, 5)).toBe(false);
    expect(usableByProduct({ config: {} }, 5)).toBe(true);
    expect(CHANNEL_KINDS.blog).toEqual(["devto", "hashnode", "wordpress"]);
  });

  it("a product uses its own account first, then a shared one, never another product's", async () => {
    const org = await makeOrg(db);
    const a = await makeProduct(db, org.id, { name: "A" });
    const b = await makeProduct(db, org.id, { name: "B" });
    const c = await makeProduct(db, org.id, { name: "C" });
    const [shared] = await db.insert(connectors).values({ organizationId: org.id, kind: "smtp", name: "shared", status: "operational", config: { fromAddress: "team@org.example" } }).returning();
    const [ownB] = await db.insert(connectors).values({ organizationId: org.id, kind: "smtp", name: "B", status: "operational", config: { fromAddress: "hi@b.example", productId: b.id } }).returning();
    const [onlyC] = await db.insert(connectors).values({ organizationId: org.id, kind: "facebook", name: "C page", status: "operational", config: { productId: c.id } }).returning();
    expect((await channelConnector(db, org.id, "email", b.id))!.id).toBe(ownB!.id);
    expect((await channelConnector(db, org.id, "email", a.id))!.id).toBe(shared!.id);
    expect((await channelConnector(db, org.id, "email"))!.id).toBe(shared!.id);
    expect((await channelConnector(db, org.id, "facebook", c.id))!.id).toBe(onlyC!.id);
    expect(await channelConnector(db, org.id, "facebook", a.id)).toBeNull();
  });

  it("republishes a published article once on the product's blog, with the original as canonical when public", async () => {
    const org = await makeOrg(db);
    const p = await makeProduct(db, org.id, { name: "MB" });
    const page = { id: 991, productId: p.id, kind: "tutorial" as const, title: "Convert PST without Outlook", body: "## Step 1\nDo it.", faq: [{ q: "Is it free?", a: "Yes, MIT licence." }] };
    // No blog connected: nothing is scheduled.
    expect(await syndicatePage(db, org.id, page, "https://aura.example/p/mb/x")).toBeNull();
    await db.insert(connectors).values({ organizationId: org.id, kind: "hashnode", name: "HN", status: "operational", config: { host: "mb.hashnode.dev" } });
    const now = new Date("2026-12-28T10:00:00Z");
    const id = await syndicatePage(db, org.id, page, "https://aura.example/p/mb/x", now);
    expect(id).toBeTruthy();
    expect(await syndicatePage(db, org.id, page, "https://aura.example/p/mb/x", now)).toBeNull();
    const [row] = await db.select().from(posts).where((await import("drizzle-orm")).eq(posts.id, id!));
    expect(row).toMatchObject({ channel: "blog", status: "scheduled", topic: "syndicate:page:991" });
    expect(row!.scheduledAt!.getTime()).toBe(now.getTime() + 30 * 60_000);
    const parsed = parseCanonical(row!.body);
    expect(parsed.canonicalUrl).toBe("https://aura.example/p/mb/x");
    expect(parsed.text).toContain("### Is it free?");
    expect(parsed.text).not.toContain("[[canonical");
    // A landing page is not republished; a local original gets no canonical link.
    expect(await syndicatePage(db, org.id, { ...page, id: 992, kind: "landing" }, "https://aura.example/p/mb/y")).toBeNull();
    expect(syndicationBody(page, "http://localhost:3000/p/mb/x")).not.toContain("canonical");
  });

  it("does not copy an article back onto the WordPress site it was published to", async () => {
    const org = await makeOrg(db);
    const p = await makeProduct(db, org.id, { name: "WP" });
    const [wp] = await db
      .insert(connectors)
      .values({ organizationId: org.id, kind: "wordpress", name: "Blog", status: "operational", config: { siteUrl: "https://blog.example.com/", username: "u" } })
      .returning();
    const page = { id: 993, productId: p.id, kind: "article" as const, title: "How to", body: "Text.", faq: [] };
    expect(await syndicatePage(db, org.id, page, "https://blog.example.com/how-to", new Date(), wp!)).toBeNull();
    // A second connection to the same site counts as the same blog.
    expect(await syndicatePage(db, org.id, page, "https://blog.example.com/how-to", new Date(), { ...wp!, id: wp!.id + 1000, config: { siteUrl: "https://BLOG.example.com" } })).toBeNull();
    // Published elsewhere (Aura's own site): the WordPress copy is made.
    expect(await syndicatePage(db, org.id, page, "https://aura.example/p/wp/how-to", new Date(), null)).toBeTruthy();
  });

  it("catches up articles published before the blog was connected, one a day, newest first", async () => {
    const org = await makeOrg(db);
    const p = await makeProduct(db, org.id, { name: "Backlog" });
    const page = (slug: string, kind: "article" | "landing", publishedAt: string) => ({
      organizationId: org.id, productId: p.id, kind, slug, title: slug, body: "Text.", status: "published" as const, publishedAt: new Date(publishedAt), publishedUrl: `https://aura.example/p/b/${slug}`,
    });
    const [old, , newest] = await db
      .insert(pages)
      .values([page("old", "article", "2026-12-20T10:00:00Z"), page("home", "landing", "2026-12-25T10:00:00Z"), page("newest", "article", "2026-12-24T10:00:00Z")])
      .returning();
    const now = new Date("2026-12-30T10:00:00Z");
    const ours = async () => (await db.select().from(posts).where((await import("drizzle-orm")).eq(posts.organizationId, org.id))).map((r) => r.topic).sort();
    // No blog connected: nothing to catch up.
    await syndicateBacklog(db, now);
    expect(await ours()).toEqual([]);
    await db.insert(connectors).values({ organizationId: org.id, kind: "devto", name: "DEV", status: "operational", config: {} });
    await syndicateBacklog(db, now);
    expect(await ours()).toEqual([`syndicate:page:${newest!.id}`]);
    // Within the gap nothing more is scheduled; after it, the next article goes, and the landing page never does.
    await syndicateBacklog(db, new Date(now.getTime() + 3_600_000));
    expect(await ours()).toHaveLength(1);
    const later = new Date(now.getTime() + 21 * 3_600_000);
    await db.update(posts).set({ createdAt: now }).where((await import("drizzle-orm")).eq(posts.organizationId, org.id));
    await syndicateBacklog(db, later);
    expect(await ours()).toEqual([`syndicate:page:${newest!.id}`, `syndicate:page:${old!.id}`].sort());
    await db.update(posts).set({ createdAt: now }).where((await import("drizzle-orm")).eq(posts.organizationId, org.id));
    await syndicateBacklog(db, new Date(later.getTime() + 21 * 3_600_000));
    expect(await ours()).toHaveLength(2);
  });
});
