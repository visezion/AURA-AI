import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const safeFetchMock = vi.hoisted(() => vi.fn());
vi.mock("@/server/safe-fetch", async (orig) => ({ ...(await orig<typeof import("@/server/safe-fetch")>()), safeFetch: safeFetchMock }));

import { connectors, evidence } from "@/db/schema";
import { encryptSecret } from "@/server/crypto";
import { researchLogins } from "@/server/research/logins";
import { collectEvidence, availableSources } from "@/server/research/collect";
import { researchFetchJson } from "@/server/research/http";
import { isAllowedByRobots, parseRobots, robotsAllows, clearRobotsCache } from "@/server/research/robots";
import { parseFeed, fetchFeed } from "@/server/research/rss";
import { SOURCES } from "@/server/research/sources";
import { bluesky, resetBlueskySession } from "@/server/research/sources/bluesky";
import { github } from "@/server/research/sources/github";
import { hackernews } from "@/server/research/sources/hackernews";
import { mastodon, queryToHashtags } from "@/server/research/sources/mastodon";
import { producthunt } from "@/server/research/sources/producthunt";
import { reddit, resetRedditToken } from "@/server/research/sources/reddit";
import { stackexchange, resetStackExchangeState } from "@/server/research/sources/stackexchange";
import { removeContacts, stripHtml } from "@/server/research/sources/util";
import { fetchPublicPage, pageEvidence } from "@/server/research/web";
import { createTestDb, makeOrg, makeProduct } from "./db";

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });

type Route = [RegExp, () => Response];
function mockFetch(routes: Route[]) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    const hit = routes.find(([re]) => re.test(url));
    if (!hit) throw new Error(`unexpected fetch ${url}`);
    return hit[1]();
  });
}

const HN = {
  hits: [
    { objectID: "111", title: "Show HN: A newsletter tool", story_text: "Hi HN!<p>We built <em>this</em> &amp; more. Mail me at jo@example.com", points: 42, num_comments: 7, created_at: "2024-05-01T10:00:00Z" },
    { objectID: "222", story_title: "Ask HN: tools?", comment_text: "Try it.<p>Call +44 20 7946 0958 or 555-123-4567", points: null, num_comments: null, created_at: "2024-05-02T10:00:00Z" },
  ],
};

beforeEach(() => {
  resetStackExchangeState();
  resetRedditToken();
  resetBlueskySession();
  clearRobotsCache();
  safeFetchMock.mockReset();
  for (const k of ["PRODUCT_HUNT_TOKEN", "REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET", "BLUESKY_IDENTIFIER", "BLUESKY_APP_PASSWORD", "GITHUB_TOKEN", "STACKEXCHANGE_KEY"]) {
    vi.stubEnv(k, "");
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("text cleaning", () => {
  it("strips HTML and decodes entities", () => {
    expect(stripHtml("<p>Hello <b>world</b> &amp; co</p><script>x()</script>")).toBe("Hello world & co");
  });
  it("removes emails and phone numbers but keeps dates and plain numbers", () => {
    const out = removeContacts("mail a.b+c@ex-ample.co.uk, call +1 (415) 555-0100 or 415-555-0100; on 2024-01-15 we had 12345678 users");
    expect(out).not.toMatch(/@|555/);
    expect(out).toContain("[contact removed]");
    expect(out).toContain("2024-01-15");
    expect(out).toContain("12345678 users");
  });
});

describe("researchFetchJson", () => {
  it("sends the AuraBot user agent and parses JSON", async () => {
    const spy = mockFetch([[/example\.com/, () => json({ ok: 1 })]]);
    await expect(researchFetchJson<{ ok: number }>("https://api.example.com/x?key=SECRET")).resolves.toEqual({ ok: 1 });
    expect((spy.mock.calls[0]![1]!.headers as Record<string, string>)["User-Agent"]).toMatch(/^AuraBot\//);
  });
  it("reports status and retry time on 429 without leaking the query string", async () => {
    mockFetch([[/./, () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } })]]);
    const err = await researchFetchJson("https://api.example.com/x?key=SECRET").catch((e: Error) => e);
    expect((err as Error).message).toMatch(/429/);
    expect((err as Error).message).toMatch(/30 seconds/);
    expect((err as Error).message).not.toContain("SECRET");
  });
  it("includes the HTTP status for other failures", async () => {
    mockFetch([[/./, () => new Response("no", { status: 500 })]]);
    await expect(researchFetchJson("https://api.example.com/x")).rejects.toThrow(/HTTP 500/);
  });
});

describe("sources", () => {
  it("hackernews maps stories and comments, strips HTML and contacts", async () => {
    mockFetch([[/hn\.algolia\.com\/api\/v1\/search\?/, () => json(HN)]]);
    const items = await hackernews.search("newsletter");
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ source: "hackernews", url: "https://news.ycombinator.com/item?id=111", signals: { points: 42, num_comments: 7 } });
    expect(items[0]!.excerpt).toContain("We built this & more.");
    expect(items[0]!.excerpt).not.toContain("jo@example.com");
    expect(items[1]!.title).toBe("Comment on: Ask HN: tools?");
    expect(items[1]!.excerpt).not.toMatch(/555|7946/);
  });

  it("stackexchange maps questions and honours backoff", async () => {
    const spy = mockFetch([
      [
        /api\.stackexchange\.com/,
        () =>
          json({
            items: [{ link: "https://stackoverflow.com/questions/1/x", title: "How &amp; why?", body: "<p>Body <code>x</code></p>", score: 5, answer_count: 2, view_count: 100, creation_date: 1700000000 }],
            backoff: 10,
            quota_remaining: 100,
          }),
      ],
    ]);
    const items = await stackexchange.search("x");
    expect(items[0]).toMatchObject({ title: "How & why?", excerpt: "Body x", signals: { score: 5, answer_count: 2, view_count: 100 } });
    expect(String(spy.mock.calls[0]![0])).toContain("filter=withbody");
    await expect(stackexchange.search("x")).rejects.toThrow(/back off/);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("github searches repositories and issues with a token when set", async () => {
    vi.stubEnv("GITHUB_TOKEN", "ghp_secret");
    const spy = mockFetch([
      [/search\/repositories/, () => json({ items: [{ html_url: "https://github.com/a/b", full_name: "a/b", description: "A tool", stargazers_count: 10, forks_count: 2, open_issues_count: 1, pushed_at: "2024-01-01T00:00:00Z" }] })],
      [/search\/issues/, () => json({ items: [{ html_url: "https://github.com/a/b/issues/1", title: "Need X", body: "Please add X", comments: 3, reactions: { total_count: 4 }, created_at: "2024-01-02T00:00:00Z" }] })],
    ]);
    const items = await github.search("tool");
    expect(items.map((i) => i.signals)).toEqual([{ stars: 10, forks: 2, open_issues: 1 }, { comments: 3, reactions: 4 }]);
    expect((spy.mock.calls[0]![1]!.headers as Record<string, string>).Authorization).toBe("Bearer ghp_secret");
  });

  it("producthunt is unavailable without a token and filters posts with one", async () => {
    expect(producthunt.unavailableReason()).toMatch(/PRODUCT_HUNT_TOKEN.*commercial use/);
    await expect(producthunt.search("x")).rejects.toThrow(/not set/);
    vi.stubEnv("PRODUCT_HUNT_TOKEN", "t");
    mockFetch([
      [
        /producthunt\.com/,
        () =>
          json({
            data: { posts: { edges: [{ node: { name: "MailBot", tagline: "Email automation", description: "Sends email", url: "https://www.producthunt.com/posts/mailbot", votesCount: 90, commentsCount: 4, createdAt: "2024-03-01T00:00:00Z" } }, { node: { name: "Other", tagline: "Games", url: "https://www.producthunt.com/posts/other" } }] } },
          }),
      ],
    ]);
    const items = await producthunt.search("email");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ url: "https://www.producthunt.com/posts/mailbot", signals: { votes: 90, comments: 4 } });
  });

  it("reddit is unavailable without credentials and uses OAuth with them", async () => {
    expect(reddit.unavailableReason()).toMatch(/Data API terms/);
    vi.stubEnv("REDDIT_CLIENT_ID", "id");
    vi.stubEnv("REDDIT_CLIENT_SECRET", "secret");
    expect(reddit.unavailableReason()).toBe("");
    const spy = mockFetch([
      [/www\.reddit\.com\/api\/v1\/access_token/, () => json({ access_token: "tok", expires_in: 3600 })],
      [/oauth\.reddit\.com\/search/, () => json({ data: { children: [{ data: { title: "Best CRM?", selftext: "Looking for one", permalink: "/r/smallbusiness/comments/1/x/", score: 12, num_comments: 5, created_utc: 1700000000 } }] } })],
    ]);
    const items = await reddit.search("crm");
    expect(items[0]).toMatchObject({ url: "https://www.reddit.com/r/smallbusiness/comments/1/x/", signals: { score: 12, num_comments: 5 } });
    expect((spy.mock.calls[1]![1]!.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(spy.mock.calls.every((c) => !String(c[0]).includes("secret"))).toBe(true);
  });

  it("mastodon turns the query into hashtags and strips HTML", async () => {
    expect(queryToHashtags("Email marketing tools")).toEqual(["emailmarketingtools", "email", "marketing"]);
    const spy = mockFetch([
      [/timelines\/tag\//, () => json([{ url: "https://mastodon.social/@a/1", content: "<p>Loving <a href=\"#\">#email</a> tools &amp; more</p>", created_at: "2024-01-01T00:00:00Z", reblogs_count: 1, favourites_count: 2, replies_count: 3 }])],
    ]);
    const items = await mastodon.search("email tools");
    expect(spy).toHaveBeenCalledTimes(3);
    expect(items).toHaveLength(1); // same post across tags is deduped
    expect(items[0]).toMatchObject({ excerpt: "Loving #email tools & more", signals: { reblogs: 1, favourites: 2, replies: 3 } });
  });

  it("bluesky is honest about the auth requirement and searches with an app password", async () => {
    expect(bluesky.unavailableReason()).toMatch(/403/);
    vi.stubEnv("BLUESKY_IDENTIFIER", "me.bsky.social");
    vi.stubEnv("BLUESKY_APP_PASSWORD", "abcd-efgh");
    mockFetch([
      [/createSession/, () => json({ accessJwt: "jwt" })],
      [/searchPosts/, () => json({ posts: [{ uri: "at://did:plc:x/app.bsky.feed.post/3k", author: { handle: "a.bsky.social" }, record: { text: "Hello marketing world", createdAt: "2024-01-01T00:00:00Z" }, likeCount: 3, repostCount: 1, replyCount: 0 }] })],
    ]);
    const items = await bluesky.search("marketing");
    expect(items[0]).toMatchObject({ url: "https://bsky.app/profile/a.bsky.social/post/3k", signals: { likes: 3, reposts: 1 } });
  });

  it("bluesky uses the organization's connected account when no server credentials are set", async () => {
    const { db, close } = await createTestDb();
    try {
      const org = await makeOrg(db);
      const other = await makeOrg(db);
      expect(await researchLogins(db, org.id)).toEqual({});
      await db.insert(connectors).values([
        { organizationId: org.id, kind: "bluesky", name: "Bluesky", status: "operational", config: { handle: "us.bsky.social", service: "https://bsky.social" }, encryptedSecret: encryptSecret(JSON.stringify({ appPassword: "app-pass" })) },
        { organizationId: other.id, kind: "bluesky", name: "Bluesky", status: "error", config: { handle: "them.bsky.social" }, encryptedSecret: encryptSecret(JSON.stringify({ appPassword: "x" })) },
      ]);
      const logins = await researchLogins(db, org.id);
      expect(logins.bluesky).toMatchObject({ identifier: "us.bsky.social", password: "app-pass" });
      expect(await researchLogins(db, other.id)).toEqual({}); // not operational
      expect(availableSources().find((s) => s.id === "bluesky")!.available).toBe(false);
      expect(availableSources(logins).find((s) => s.id === "bluesky")!.available).toBe(true);

      let sessionBody = "";
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (/createSession/.test(url)) {
          sessionBody = String(init?.body ?? "");
          return json({ accessJwt: "jwt" });
        }
        if (/searchPosts/.test(url)) return json({ posts: [{ uri: "at://did:plc:x/app.bsky.feed.post/9z", author: { handle: "b.bsky.social" }, record: { text: "Need a marketing tool" } }] });
        throw new Error(`unexpected fetch ${url}`);
      });
      const r = await collectEvidence(db, { organizationId: org.id, productId: null, queries: ["marketing"], sources: ["bluesky"], delayMs: 0 });
      expect(r.skipped).toEqual([]);
      expect(r.errors).toEqual([]);
      expect(r.evidence).toHaveLength(1);
      expect(JSON.parse(sessionBody)).toEqual({ identifier: "us.bsky.social", password: "app-pass" });
    } finally {
      await close();
    }
  });

  it("registers every source with its own id", () => {
    expect(SOURCES.map((s) => s.id).sort()).toEqual(["bluesky", "github", "hackernews", "mastodon", "producthunt", "reddit", "stackexchange"]);
    const a = availableSources();
    expect(a.find((s) => s.id === "reddit")!.available).toBe(false);
    expect(a.find((s) => s.id === "hackernews")!.available).toBe(true);
  });
});

describe("robots", () => {
  const txt = `User-agent: *\nDisallow: /private\nAllow: /private/public\nDisallow: /tmp$\n\nUser-agent: AuraBot\nDisallow: /secret\n`;
  it("prefers the AuraBot group over *", () => {
    const p = parseRobots(txt);
    expect(isAllowedByRobots(p, "/secret/x")).toBe(false);
    expect(isAllowedByRobots(p, "/private")).toBe(true);
  });
  it("uses longest match, Allow beating Disallow, wildcards and anchors", () => {
    const p = parseRobots(txt.split("User-agent: AuraBot")[0]!);
    expect(isAllowedByRobots(p, "/private/a")).toBe(false);
    expect(isAllowedByRobots(p, "/private/public/a")).toBe(true);
    expect(isAllowedByRobots(p, "/tmp")).toBe(false);
    expect(isAllowedByRobots(p, "/tmpfile")).toBe(true);
    expect(isAllowedByRobots(parseRobots("User-agent: *\nDisallow: /*.pdf$"), "/a/b.pdf")).toBe(false);
    expect(isAllowedByRobots(parseRobots("User-agent: *\nDisallow:"), "/anything")).toBe(true);
  });
  it("allows on 404, disallows on 5xx and on failures, and caches per origin", async () => {
    safeFetchMock.mockResolvedValueOnce({ url: "", status: 404, contentType: "text/html", text: "<html>nope</html>" });
    expect(await robotsAllows("https://a.test/page")).toBe(true);
    expect(await robotsAllows("https://a.test/other")).toBe(true);
    expect(safeFetchMock).toHaveBeenCalledTimes(1);
    safeFetchMock.mockResolvedValueOnce({ url: "", status: 503, contentType: "text/plain", text: "" });
    expect(await robotsAllows("https://b.test/page")).toBe(false);
    safeFetchMock.mockRejectedValueOnce(new Error("timeout"));
    expect(await robotsAllows("https://c.test/page")).toBe(false);
    safeFetchMock.mockResolvedValueOnce({ url: "", status: 200, contentType: "text/plain", text: "User-agent: *\nDisallow: /no" });
    expect(await robotsAllows("https://d.test/no/x")).toBe(false);
    expect(await robotsAllows("https://d.test/yes")).toBe(true);
  });
});

describe("web pages", () => {
  const html = "<html><head><title>Acme &amp; Co</title></head><body><h1>Pricing</h1><p>From $9. Email sales@acme.test</p><script>x()</script></body></html>";
  it("fetches after robots and builds evidence without contact data", async () => {
    safeFetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/robots.txt")
        ? { url, status: 200, contentType: "text/plain", text: "User-agent: *\nDisallow: /admin" }
        : { url, status: 200, contentType: "text/html", text: html },
    );
    const page = await fetchPublicPage("https://acme.test/pricing");
    expect(page.title).toBe("Acme & Co");
    expect(page.text).toContain("Pricing");
    const ev = await pageEvidence("https://acme.test/pricing");
    expect(ev).toMatchObject({ source: "web", title: "Acme & Co" });
    expect(ev.excerpt).not.toContain("sales@acme.test");
    await expect(fetchPublicPage("https://acme.test/admin")).rejects.toThrow(/robots/);
  });
});

describe("rss", () => {
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title>
    <item><title><![CDATA[Post one & more]]></title><link>https://blog.test/1?utm_source=x</link><pubDate>Mon, 01 Jan 2024 10:00:00 GMT</pubDate><description><![CDATA[<p>Hello <b>feed</b>, mail a@b.co</p>]]></description></item>
    <item><title>No link</title></item></channel></rss>`;
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><title>A</title>
    <entry><title>Atom post</title><link rel="alternate" href="/posts/2"/><link rel="self" href="/x"/><updated>2024-02-01T00:00:00Z</updated><summary type="html">&lt;p&gt;Summary &amp;amp; text&lt;/p&gt;</summary></entry></feed>`;
  it("parses RSS 2.0", () => {
    const items = parseFeed(rss, "https://blog.test/feed");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ source: "rss", title: "Post one & more", url: "https://blog.test/1?utm_source=x" });
    expect(items[0]!.excerpt).toBe("Hello feed, mail [contact removed]");
    expect(items[0]!.publishedAt?.toISOString()).toBe("2024-01-01T10:00:00.000Z");
  });
  it("parses Atom with relative links", () => {
    const items = parseFeed(atom, "https://blog.test/atom.xml");
    expect(items[0]).toMatchObject({ url: "https://blog.test/posts/2", title: "Atom post" });
    expect(items[0]!.excerpt).toBe("Summary & text");
  });
  it("fetchFeed rejects non-feeds", async () => {
    safeFetchMock.mockResolvedValueOnce({ url: "https://x.test/f", status: 200, contentType: "text/html", text: "<html></html>" });
    await expect(fetchFeed("https://x.test/f")).rejects.toThrow(/does not look like/);
    safeFetchMock.mockResolvedValueOnce({ url: "https://x.test/f", status: 200, contentType: "application/rss+xml", text: rss });
    expect(await fetchFeed("https://x.test/f")).toHaveLength(1);
  });
});

describe("collectEvidence", () => {
  async function setup() {
    const { db, close } = await createTestDb();
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id);
    return { db, close, org, product };
  }

  it("stores deduplicated evidence, isolates failures and lists skipped sources", async () => {
    const { db, close, org, product } = await setup();
    mockFetch([
      [/hn\.algolia\.com/, () => json(HN)],
      [/api\.stackexchange\.com/, () => new Response("boom", { status: 500 })],
      [/api\.github\.com/, () => new Response("no", { status: 500 })],
      [/mastodon\.social/, () => json([])],
    ]);
    const base = { organizationId: org.id, productId: product.id, delayMs: 0 };
    const r = await collectEvidence(db, { ...base, queries: ["newsletter", "newsletter tool"], sources: ["hackernews", "stackexchange", "reddit", "mastodon"] });
    expect(r.evidence.length).toBe(4); // same two items from both queries (upserted, one row each)
    const rows = await db.select().from(evidence);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.productId).toBe(product.id);
    expect(r.errors.map((e) => e.source)).toEqual(["stackexchange", "stackexchange"]);
    expect(r.errors[0]!.message).toMatch(/HTTP 500/);
    expect(r.skipped).toEqual([{ source: "reddit", reason: expect.stringMatching(/REDDIT_CLIENT_ID/) }]);
    await close();
  });

  it("caps outbound requests at 40 and collects feeds and pages", async () => {
    const { db, close, org } = await setup();
    const spy = mockFetch([[/hn\.algolia\.com/, () => json({ hits: [] })]]);
    const queries = Array.from({ length: 60 }, (_, i) => `query ${i}`);
    const r = await collectEvidence(db, { organizationId: org.id, productId: null, queries, sources: ["hackernews"], delayMs: 0 });
    expect(spy).toHaveBeenCalledTimes(40);
    expect(r.skipped[0]!.reason).toMatch(/cap/);

    safeFetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return { url, status: 404, contentType: "text/plain", text: "" };
      if (url.includes("feed")) return { url, status: 200, contentType: "application/rss+xml", text: `<rss><channel><item><title>T</title><link>https://blog.test/p</link></item></channel></rss>` };
      return { url, status: 200, contentType: "text/html", text: "<title>P</title><p>Body</p>" };
    });
    const r2 = await collectEvidence(db, { organizationId: org.id, productId: null, queries: [], feeds: ["https://blog.test/feed", "https://bad.test/feed-x"], pages: ["https://acme.test/"], delayMs: 0 });
    expect(r2.evidence.map((e) => e.source).sort()).toEqual(["rss", "rss", "web"]);
    await close();
  });

  it("stops when aborted", async () => {
    const { db, close, org } = await setup();
    const spy = mockFetch([[/hn\.algolia\.com/, () => json({ hits: [] })]]);
    const ac = new AbortController();
    ac.abort();
    const r = await collectEvidence(db, { organizationId: org.id, productId: null, queries: ["a"], sources: ["hackernews"], signal: ac.signal, delayMs: 0 });
    expect(spy).not.toHaveBeenCalled();
    expect(r.evidence).toEqual([]);
    await close();
  });
});
