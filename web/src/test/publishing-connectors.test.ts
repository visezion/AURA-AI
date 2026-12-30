import { afterEach, describe, expect, it, vi } from "vitest";
import { createBlueskyConnector } from "@/server/connectors/bluesky";
import { createDevtoConnector, devtoTags } from "@/server/connectors/devto";
import { createFacebookConnector, exchangeForPageToken } from "@/server/connectors/facebook";
import { connectorFetch, failResponse, linkRanges, safeBaseUrl, splitTitle, stripLinks } from "@/server/connectors/http";
import { LINKEDIN_VERSION, createLinkedInConnector, escapeLittleText } from "@/server/connectors/linkedin";
import { ConnectorError } from "@/server/connectors/types";
import { createWordPressConnector, markdownToHtml } from "@/server/connectors/wordpress";
import { X_TOKEN_URL, createXConnector } from "@/server/connectors/x";

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

type Call = { url: string; init: RequestInit };
type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

/** Stubs global fetch with a handler and records every call. */
function stubFetch(handler: Handler) {
  const calls: Call[] = [];
  const f = vi.fn(async (url: unknown, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return handler(call.url, call.init);
  });
  vi.stubGlobal("fetch", f);
  return { f, calls };
}

const hdr = (c: Call, name: string) => (c.init.headers as Record<string, string>)[name];
const bodyJson = (c: Call) => JSON.parse(c.init.body as string) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON bodies are inspected freely in tests
const caught = async (p: Promise<unknown>) => (await p.catch((e) => e)) as ConnectorError;

describe("http helpers", () => {
  it("linkRanges returns plain ASCII byte offsets", () => {
    const text = "Read https://aura.example/a now";
    expect(linkRanges(text)).toEqual([{ uri: "https://aura.example/a", byteStart: 5, byteEnd: 27 }]);
  });

  it("linkRanges counts UTF-8 bytes for emoji and accents before a link", () => {
    const text = "Café 🚀 https://x.example/p";
    const [r] = linkRanges(text);
    const bytes = new TextEncoder().encode(text);
    expect(new TextDecoder().decode(bytes.slice(r!.byteStart, r!.byteEnd))).toBe("https://x.example/p");
    // "Café " = 6 bytes, "🚀" = 4 bytes, " " = 1
    expect(r!.byteStart).toBe(11);
    expect(r!.byteStart).not.toBe(text.indexOf("https"));
  });

  it("linkRanges excludes trailing punctuation and finds several links", () => {
    const rs = linkRanges("See https://a.example/x, and (https://b.example/y).");
    expect(rs.map((r) => r.uri)).toEqual(["https://a.example/x", "https://b.example/y"]);
  });

  it("stripLinks removes URLs and tidies whitespace", () => {
    expect(stripLinks("Big news https://a.example/x today")).toBe("Big news today");
    expect(stripLinks("Line one\n\n\n\nhttps://a.example\nLine two")).toBe("Line one\n\nLine two");
    expect(stripLinks("https://a.example")).toBe("");
  });

  it("splitTitle uses a leading # heading, else the first line, else the fallback", () => {
    expect(splitTitle("# My Title\n\nBody text", "Update")).toEqual({ title: "My Title", body: "Body text" });
    expect(splitTitle("A reasonably long first line\nmore", "Update").title).toBe("A reasonably long first line");
    expect(splitTitle("short\nmore", "Update").title).toBe("Update");
  });

  it("safeBaseUrl requires https but allows local http", () => {
    expect(safeBaseUrl(" https://blog.example ", "WP").host).toBe("blog.example");
    expect(safeBaseUrl("http://localhost:3000", "WP").hostname).toBe("localhost");
    expect(() => safeBaseUrl("http://blog.example", "WP")).toThrow(/https/);
    expect(() => safeBaseUrl("not a url", "WP")).toThrow(/valid URL/);
  });

  it("failResponse: 401 and 403 are permanent, 429 and 5xx retryable", async () => {
    for (const [status, retryable] of [[401, false], [403, false], [404, false], [429, true], [500, true], [503, true]] as const) {
      stubFetch(() => json({ error: "nope" }, status));
      const err = await caught(connectorFetch("Svc", "https://svc.example/x").then((r) => failResponse("Svc", r, "reconnect")));
      expect(err).toBeInstanceOf(ConnectorError);
      expect(err.retryable).toBe(retryable);
      expect(err.unknownOutcome).toBe(false);
      expect(err.credentials).toBe(status === 401);
    }
  });

  it("failResponse: a revoked or expired refresh token needs a reconnect; other 400s do not", async () => {
    stubFetch(() => json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400));
    const revoked = await caught(connectorFetch("YouTube", "https://oauth2.example/token").then((r) => failResponse("YouTube", r, "reconnect YouTube")));
    expect(revoked.credentials).toBe(true);
    expect(revoked.message).toMatch(/reconnect YouTube/);
    stubFetch(() => json({ error: "bad text" }, 400));
    const bad = await caught(connectorFetch("Svc", "https://svc.example/x").then((r) => failResponse("Svc", r, "reconnect")));
    expect(bad.credentials).toBe(false);
  });

  it("network failure with sends:true is an unknown outcome; without it is not", async () => {
    stubFetch(() => Promise.reject(new TypeError("reset")));
    const sent = await caught(connectorFetch("Svc", "https://svc.example", { method: "POST", sends: true }));
    expect(sent.unknownOutcome).toBe(true);
    expect(sent.retryable).toBe(true);
    const read = await caught(connectorFetch("Svc", "https://svc.example"));
    expect(read.unknownOutcome).toBe(false);
    expect(read.retryable).toBe(true);
  });
});

describe("bluesky connector", () => {
  const session = { accessJwt: "jwt-1", did: "did:plc:abc", handle: "aura.bsky.social" };
  const make = () => createBlueskyConnector({ service: "https://bsky.social", handle: "@aura.bsky.social", appPassword: "app-pass" });
  const router: Handler = (url) => {
    if (url.endsWith("createSession")) return json(session);
    if (url.endsWith("createRecord")) return json({ uri: "at://did:plc:abc/app.bsky.feed.post/3kabc", cid: "c" });
    return json({}, 404);
  };

  it("creates a session then a record with did, collection, text and facets", async () => {
    const { calls } = stubFetch(router);
    const text = "Café 🚀 see https://aura.example/p now";
    const r = await make().publish({ text, idempotencyKey: "k" });
    expect(calls[0]!.url).toBe("https://bsky.social/xrpc/com.atproto.server.createSession");
    expect(bodyJson(calls[0]!)).toEqual({ identifier: "aura.bsky.social", password: "app-pass" });
    expect(calls[1]!.url).toBe("https://bsky.social/xrpc/com.atproto.repo.createRecord");
    expect(hdr(calls[1]!, "Authorization")).toBe("Bearer jwt-1");
    const b = bodyJson(calls[1]!);
    expect(b.repo).toBe("did:plc:abc");
    expect(b.collection).toBe("app.bsky.feed.post");
    expect(b.record.text).toBe(text);
    const facet = b.record.facets[0];
    expect(facet.features[0]).toEqual({ $type: "app.bsky.richtext.facet#link", uri: "https://aura.example/p" });
    const slice = new TextEncoder().encode(text).slice(facet.index.byteStart, facet.index.byteEnd);
    expect(new TextDecoder().decode(slice)).toBe("https://aura.example/p");
    expect(r).toEqual({ externalId: "at://did:plc:abc/app.bsky.feed.post/3kabc", url: "https://bsky.app/profile/aura.bsky.social/post/3kabc" });
  });

  it("omits facets when there are no links and reuses the session", async () => {
    const { calls } = stubFetch(router);
    const c = make();
    await c.publish({ text: "plain", idempotencyKey: "1" });
    await c.publish({ text: "plain two", idempotencyKey: "2" });
    expect(calls.filter((x) => x.url.endsWith("createSession"))).toHaveLength(1);
    expect(calls.filter((x) => x.url.endsWith("createRecord"))).toHaveLength(2);
    expect(bodyJson(calls[1]!).record.facets).toBeUndefined();
  });

  it("check returns the handle label and maps a bad password to restricted", async () => {
    stubFetch(router);
    expect(await make().check()).toMatchObject({ ok: true, status: "operational", accountLabel: "@aura.bsky.social" });
    stubFetch(() => json({ error: "AuthenticationRequired" }, 401));
    expect(await make().check()).toMatchObject({ ok: false, status: "restricted" });
  });

  it("getStatus reads metrics from the public API", async () => {
    const { calls } = stubFetch(() => json({ posts: [{ uri: "u", likeCount: 3, repostCount: 2, replyCount: 1, quoteCount: 4 }] }));
    const s = await make().getStatus("at://did:plc:abc/app.bsky.feed.post/3kabc");
    expect(calls[0]!.url.startsWith("https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?uris=")).toBe(true);
    expect(calls[0]!.url).toContain(encodeURIComponent("at://did:plc:abc/app.bsky.feed.post/3kabc"));
    expect(s).toEqual({ exists: true, url: "https://bsky.app/profile/did:plc:abc/post/3kabc", metrics: { likes: 3, reposts: 2, replies: 1, quotes: 4 } });
  });

  it("getStatus reports a missing post as exists:false", async () => {
    stubFetch(() => json({ posts: [] }));
    expect(await make().getStatus("at://did:plc:abc/app.bsky.feed.post/gone")).toEqual({ exists: false });
  });

  it("findByIdempotency matches normalised text", async () => {
    stubFetch((url) =>
      url.endsWith("createSession")
        ? json(session)
        : json({ feed: [{ post: { uri: "at://did:plc:abc/app.bsky.feed.post/r1", record: { text: "Hello   brave\nworld" } } }] }),
    );
    const hit = await make().findByIdempotency!("Hello brave world");
    expect(hit).toEqual({ externalId: "at://did:plc:abc/app.bsky.feed.post/r1", url: "https://bsky.app/profile/aura.bsky.social/post/r1" });
    expect(await make().findByIdempotency!("Different text")).toBeNull();
  });

  it("rate limiting on publish is retryable with a known outcome", async () => {
    stubFetch((url) => (url.endsWith("createSession") ? json(session) : json({ error: "RateLimit" }, 429)));
    const err = await caught(make().publish({ text: "x", idempotencyKey: "k" }));
    expect(err.retryable).toBe(true);
    expect(err.unknownOutcome).toBe(false);
  });
});

describe("dev.to connector", () => {
  const make = (o: { tags?: string; canonicalBase?: string } = {}) => createDevtoConnector({ apiKey: "dev-key", ...o });

  it("devtoTags normalises to at most four lowercase alphanumeric tags", () => {
    expect(devtoTags("Next.js, TypeScript  Web-Dev AI, extra, more")).toBe("nextjs,typescript,webdev,ai");
    expect(devtoTags("")).toBe("");
  });

  it("publishes a titled article with headers, tags and canonical url", async () => {
    const { calls } = stubFetch(() => json({ id: 77, url: "https://dev.to/a/post-77" }, 201));
    const r = await make({ tags: "Marketing, SEO, AI", canonicalBase: "https://aura.example/blog/x" }).publish({
      text: "# Launch Day\n\nBody **here**.",
      idempotencyKey: "k",
    });
    const c = calls[0]!;
    expect(c.url).toBe("https://dev.to/api/articles");
    expect(c.init.method).toBe("POST");
    expect(hdr(c, "api-key")).toBe("dev-key");
    expect(hdr(c, "Accept")).toBe("application/vnd.forem.api-v1+json");
    expect(bodyJson(c).article).toEqual({
      title: "Launch Day",
      body_markdown: "Body **here**.",
      published: true,
      tags: "marketing,seo,ai",
      canonical_url: "https://aura.example/blog/x",
    });
    expect(r).toEqual({ externalId: "77", url: "https://dev.to/a/post-77" });
  });

  it("omits tags and canonical_url when not configured, and honours an explicit title", async () => {
    const { calls } = stubFetch(() => json({ id: 1, url: "u" }));
    await make().publish({ text: "# Not used\nbody", title: "Given", idempotencyKey: "k" });
    const a = bodyJson(calls[0]!).article;
    expect(a.title).toBe("Given");
    expect(a.body_markdown).toBe("# Not used\nbody");
    expect(a.tags).toBeUndefined();
    expect(a.canonical_url).toBeUndefined();
  });

  it("check shows dev.to/<username>; 401 is restricted", async () => {
    stubFetch(() => json({ username: "aura" }));
    expect(await make().check()).toMatchObject({ ok: true, accountLabel: "dev.to/aura" });
    stubFetch(() => json({ error: "unauthorized" }, 401));
    expect(await make().check()).toMatchObject({ ok: false, status: "restricted" });
  });

  it("getStatus reads metrics from the owner's article list", async () => {
    stubFetch(() => json([{ id: 5, url: "https://dev.to/x", public_reactions_count: 9, comments_count: 2, page_views_count: 100 }]));
    expect(await make().getStatus("5")).toEqual({ exists: true, url: "https://dev.to/x", metrics: { reactions: 9, comments: 2, views: 100 } });
  });
});

describe("wordpress connector", () => {
  const make = () => createWordPressConnector({ siteUrl: "https://blog.example", username: "editor", appPassword: "abcd efgh ijkl" });

  it("markdownToHtml renders headings, lists, links and escapes markup", () => {
    expect(markdownToHtml("# Title")).toBe("<h2>Title</h2>");
    expect(markdownToHtml("### Deep")).toBe("<h4>Deep</h4>");
    expect(markdownToHtml("- one\n- two")).toBe("<ul><li>one</li><li>two</li></ul>");
    expect(markdownToHtml("See [docs](https://a.example/d) and **bold**")).toBe('<p>See <a href="https://a.example/d">docs</a> and <strong>bold</strong></p>');
    expect(markdownToHtml("Visit https://a.example/x.")).toBe('<p>Visit <a href="https://a.example/x">https://a.example/x</a>.</p>');
    const evil = markdownToHtml("<script>alert(1)</script> & more");
    expect(evil).not.toContain("<script>");
    expect(evil).toContain("&lt;script&gt;");
    expect(evil).toContain("&amp; more");
  });

  it("publishes to /wp-json/wp/v2/posts with Basic auth (spaces removed) and status publish", async () => {
    const { calls } = stubFetch(() => json({ id: 12, link: "https://blog.example/hello" }, 201));
    const r = await make().publish({ text: "# Hello World\n\nFirst paragraph.", idempotencyKey: "k" });
    const c = calls[0]!;
    expect(c.url).toBe("https://blog.example/wp-json/wp/v2/posts");
    expect(c.init.method).toBe("POST");
    expect(hdr(c, "Authorization")).toBe(`Basic ${Buffer.from("editor:abcdefghijkl").toString("base64")}`);
    expect(bodyJson(c)).toEqual({ title: "Hello World", content: "<p>First paragraph.</p>", status: "publish" });
    expect(r).toEqual({ externalId: "12", url: "https://blog.example/hello" });
  });

  it("check is restricted when the user cannot publish_posts", async () => {
    stubFetch(() => json({ username: "editor", capabilities: { publish_posts: false } }));
    expect(await make().check()).toMatchObject({ ok: false, status: "restricted" });
  });

  it("check is operational with an account label otherwise", async () => {
    stubFetch(() => json({ username: "editor", capabilities: { publish_posts: true } }));
    expect(await make().check()).toMatchObject({ ok: true, accountLabel: "editor@blog.example" });
  });

  it("requires https for the site url", () => {
    expect(() => createWordPressConnector({ siteUrl: "http://blog.example", username: "u", appPassword: "p" })).toThrow(ConnectorError);
  });

  it("getStatus: 404 and trash mean the post is gone", async () => {
    stubFetch(() => json({}, 404));
    expect(await make().getStatus("3")).toEqual({ exists: false });
    stubFetch(() => json({ status: "trash", link: "l" }));
    expect((await make().getStatus("3")).exists).toBe(false);
  });
});

describe("x connector", () => {
  const future = () => new Date(Date.now() + 3600_000).toISOString();
  const secrets = (o: Partial<{ accessToken: string; refreshToken: string; expiresAt: string }> = {}) => ({
    clientId: "cid",
    clientSecret: "csecret",
    accessToken: "acc-1",
    expiresAt: future(),
    ...o,
  });
  const tweetOk = () => json({ data: { id: "180", text: "t" } }, 201);

  it("posts to /2/tweets with bearer token and Idempotency-Key", async () => {
    const { calls } = stubFetch(tweetOk);
    const r = await createXConnector({ secrets: secrets(), username: "aura", includeLinks: true }).publish({ text: "hello", idempotencyKey: "idem-9" });
    const c = calls[0]!;
    expect(c.url).toBe("https://api.x.com/2/tweets");
    expect(hdr(c, "Authorization")).toBe("Bearer acc-1");
    expect(hdr(c, "Idempotency-Key")).toBe("idem-9");
    expect(bodyJson(c)).toEqual({ text: "hello" });
    expect(r).toEqual({ externalId: "180", url: "https://x.com/aura/status/180" });
  });

  it("strips links when includeLinks=false and keeps them when true", async () => {
    const text = "New post https://aura.example/p out now";
    let s = stubFetch(tweetOk);
    await createXConnector({ secrets: secrets(), includeLinks: false }).publish({ text, idempotencyKey: "k" });
    expect(bodyJson(s.calls[0]!).text).toBe("New post out now");
    s = stubFetch(tweetOk);
    await createXConnector({ secrets: secrets(), includeLinks: true }).publish({ text, idempotencyKey: "k" });
    expect(bodyJson(s.calls[0]!).text).toBe(text);
  });

  it("refuses to post when only a link remains after stripping", async () => {
    const { f } = stubFetch(tweetOk);
    const err = await caught(createXConnector({ secrets: secrets(), includeLinks: false }).publish({ text: "https://aura.example", idempotencyKey: "k" }));
    expect(err.retryable).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("refreshes an expired token, persists rotated secrets and posts with the new token", async () => {
    const persist = vi.fn(async () => {});
    const { calls } = stubFetch((url) =>
      url === X_TOKEN_URL ? json({ access_token: "acc-2", refresh_token: "ref-2", expires_in: 7200 }) : tweetOk(),
    );
    const c = createXConnector({
      secrets: secrets({ expiresAt: new Date(Date.now() - 1000).toISOString(), refreshToken: "ref-1" }),
      includeLinks: true,
      persist,
    });
    await c.publish({ text: "hi", idempotencyKey: "k" });
    expect(calls).toHaveLength(2);
    const refresh = calls[0]!;
    expect(refresh.url).toBe(X_TOKEN_URL);
    expect(hdr(refresh, "Authorization")).toBe(`Basic ${Buffer.from("cid:csecret").toString("base64")}`);
    const form = refresh.init.body as URLSearchParams;
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("ref-1");
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "acc-2", refreshToken: "ref-2" }));
    expect(hdr(calls[1]!, "Authorization")).toBe("Bearer acc-2");
  });

  it("expired without a refresh token is a non-retryable error and makes no call", async () => {
    const { f } = stubFetch(tweetOk);
    const err = await caught(
      createXConnector({ secrets: secrets({ expiresAt: new Date(Date.now() - 1000).toISOString() }), includeLinks: true }).publish({ text: "hi", idempotencyKey: "k" }),
    );
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err.retryable).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("metrics are off and getStatus makes no fetch call", async () => {
    const { f } = stubFetch(tweetOk);
    const c = createXConnector({ secrets: secrets(), username: "aura", includeLinks: true });
    expect(c.capabilities.metrics).toBe(false);
    expect(await c.getStatus("55")).toEqual({ exists: true, url: "https://x.com/aura/status/55" });
    expect(f).not.toHaveBeenCalled();
  });

  it("a lost answer on tweet creation is an unknown outcome", async () => {
    stubFetch(() => Promise.reject(new TypeError("timeout")));
    const err = await caught(createXConnector({ secrets: secrets(), includeLinks: true }).publish({ text: "hi", idempotencyKey: "k" }));
    expect(err.unknownOutcome).toBe(true);
  });
});

describe("linkedin connector", () => {
  const make = (expiresAt?: string) => createLinkedInConnector({ accessToken: "li-tok", expiresAt });
  const router: Handler = (url) => {
    if (url === "https://api.linkedin.com/v2/userinfo") return json({ sub: "abc123", name: "Ada Lovelace" });
    return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:999" } });
  };

  it("escapeLittleText escapes every reserved character", () => {
    for (const ch of ["(", ")", "[", "]", "{", "}", "<", ">", "@", "|", "~", "_", "*", "#", "\\"]) {
      expect(escapeLittleText(ch)).toBe(`\\${ch}`);
    }
    expect(escapeLittleText("Hello #tag (v2) a_b")).toBe("Hello \\#tag \\(v2\\) a\\_b");
    expect(escapeLittleText("plain text.")).toBe("plain text.");
  });

  it("looks up the member then posts with versioned headers and PUBLISHED state", async () => {
    const { calls } = stubFetch(router);
    const r = await make().publish({ text: "Hi #team", idempotencyKey: "k" });
    expect(calls[0]!.url).toBe("https://api.linkedin.com/v2/userinfo");
    const c = calls[1]!;
    expect(c.url).toBe("https://api.linkedin.com/rest/posts");
    expect(c.init.method).toBe("POST");
    expect(hdr(c, "Linkedin-Version")).toBe(LINKEDIN_VERSION);
    expect(hdr(c, "X-Restli-Protocol-Version")).toBe("2.0.0");
    expect(hdr(c, "Authorization")).toBe("Bearer li-tok");
    const b = bodyJson(c);
    expect(b.author).toBe("urn:li:person:abc123");
    expect(b.lifecycleState).toBe("PUBLISHED");
    expect(b.commentary).toBe("Hi \\#team");
    expect(r).toEqual({ externalId: "urn:li:share:999", url: "https://www.linkedin.com/feed/update/urn:li:share:999/" });
  });

  it("a success response without x-restli-id is an unknown outcome", async () => {
    stubFetch((url) => (url.includes("userinfo") ? json({ sub: "s" }) : new Response(null, { status: 201 })));
    const err = await caught(make().publish({ text: "x", idempotencyKey: "k" }));
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err.unknownOutcome).toBe(true);
  });

  it("an expired token fails check without any fetch", async () => {
    const { f } = stubFetch(router);
    const h = await make(new Date(Date.now() - 86_400_000).toISOString()).check();
    expect(h.ok).toBe(false);
    expect(h.status).toBe("restricted");
    expect(f).not.toHaveBeenCalled();
  });

  it("check shows the member name and expiry date", async () => {
    stubFetch(router);
    const exp = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const h = await make(exp).check();
    expect(h.ok).toBe(true);
    expect(h.accountLabel).toBe(`Ada Lovelace · access until ${exp.slice(0, 10)}`);
  });
});

describe("facebook connector", () => {
  const accounts = (pages: unknown[]) => (url: string) =>
    url.includes("/oauth/access_token") ? json({ access_token: "long-user" }) : url.includes("/me/accounts") ? json({ data: pages }) : json({}, 404);

  const exch = (pageId?: string) => exchangeForPageToken({ appId: "app", appSecret: "sec", userToken: "short", pageId });

  it("exchangeForPageToken exchanges the user token then lists accounts", async () => {
    const { calls } = stubFetch(accounts([{ id: "1", name: "One", access_token: "pt-1", tasks: ["CREATE_CONTENT"] }, { id: "2", name: "Two", access_token: "pt-2" }]));
    expect(await exch()).toEqual({ pageId: "1", pageName: "One", pageToken: "pt-1" });
    const q = new URL(calls[0]!.url).searchParams;
    expect(q.get("grant_type")).toBe("fb_exchange_token");
    expect(q.get("fb_exchange_token")).toBe("short");
    expect(q.get("client_id")).toBe("app");
    expect(calls[1]!.url).toContain("https://graph.facebook.com/v27.0/me/accounts");
    expect(calls[1]!.url).toContain("access_token=long-user");
  });

  it("picks the requested page", async () => {
    stubFetch(accounts([{ id: "1", name: "One", access_token: "pt-1" }, { id: "2", name: "Two", access_token: "pt-2" }]));
    expect(await exch("2")).toEqual({ pageId: "2", pageName: "Two", pageToken: "pt-2" });
  });

  it("errors when the page is missing, has no token, or lacks CREATE_CONTENT", async () => {
    stubFetch(accounts([{ id: "1", name: "One", access_token: "pt-1" }]));
    await expect(exch("9")).rejects.toThrow(/not among the Pages/);
    stubFetch(accounts([]));
    await expect(exch()).rejects.toThrow(/cannot manage any Page/);
    stubFetch(accounts([{ id: "1", name: "One", access_token: "pt-1", tasks: ["ANALYZE"] }]));
    await expect(exch()).rejects.toThrow(/Create content/);
    stubFetch(accounts([{ id: "1", name: "One" }]));
    await expect(exch()).rejects.toThrow(/no token/);
  });

  const make = () => createFacebookConnector({ pageId: "555", pageToken: "page-tok" });

  it("publishes a form body to /v27.0/{pageId}/feed with message and first link, then fetches the permalink", async () => {
    const { calls } = stubFetch((url) =>
      url.endsWith("/555/feed") ? json({ id: "555_777" }) : json({ permalink_url: "https://www.facebook.com/555/posts/777" }),
    );
    const text = "Look https://a.example/one and https://b.example/two";
    const r = await make().publish({ text, idempotencyKey: "k" });
    const c = calls[0]!;
    expect(c.url).toBe("https://graph.facebook.com/v27.0/555/feed");
    expect(c.init.method).toBe("POST");
    expect(hdr(c, "Content-Type")).toBe("application/x-www-form-urlencoded");
    const form = c.init.body as URLSearchParams;
    expect(form.get("message")).toBe(text);
    expect(form.get("link")).toBe("https://a.example/one");
    expect(form.get("access_token")).toBe("page-tok");
    expect(calls[1]!.url).toContain("/555_777?fields=permalink_url");
    expect(r).toEqual({ externalId: "555_777", url: "https://www.facebook.com/555/posts/777" });
  });

  it("sets no link param without links and falls back to a constructed url if the permalink read fails", async () => {
    const { calls } = stubFetch((url) => (url.endsWith("/feed") ? json({ id: "555_8" }) : json({ error: "x" }, 500)));
    const r = await make().publish({ text: "no links here", idempotencyKey: "k" });
    expect((calls[0]!.init.body as URLSearchParams).has("link")).toBe(false);
    expect(r.url).toBe("https://www.facebook.com/555_8");
  });

  it("getStatus maps reactions, comments and shares", async () => {
    stubFetch(() => json({ permalink_url: "https://www.facebook.com/p", shares: { count: 3 }, reactions: { summary: { total_count: 11 } }, comments: { summary: { total_count: 4 } } }));
    expect(await make().getStatus("555_777")).toEqual({ exists: true, url: "https://www.facebook.com/p", metrics: { reactions: 11, comments: 4, shares: 3 } });
  });

  it("getStatus treats a 404 as missing and defaults absent counts to zero", async () => {
    stubFetch(() => json({ error: {} }, 404));
    expect(await make().getStatus("x")).toEqual({ exists: false });
    stubFetch(() => json({}));
    expect((await make().getStatus("x")).metrics).toEqual({ reactions: 0, comments: 0, shares: 0 });
  });

  it("check shows the page name", async () => {
    stubFetch(() => json({ id: "555", name: "Aura Page" }));
    expect((await make().check()).accountLabel).toBe("Page “Aura Page”");
  });
});
