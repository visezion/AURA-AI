import { afterEach, describe, expect, it, vi } from "vitest";
import { createMastodonConnector } from "@/server/connectors/mastodon";
import { ConnectorError } from "@/server/connectors/types";
import { htmlToText, isPrivateAddress, safeFetch } from "@/server/safe-fetch";

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const make = () => createMastodonConnector({ instanceUrl: "https://mastodon.example", accessToken: "tok-1" });
const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name];

describe("mastodon connector", () => {
  it("publish sends Idempotency-Key and bearer token and returns id/url", async () => {
    const f = vi.fn(async () => json({ id: "109", url: "https://mastodon.example/@a/109" }));
    vi.stubGlobal("fetch", f);
    const r = await make().publish({ text: "Hello world", idempotencyKey: "idem-42" });
    expect(r).toEqual({ externalId: "109", url: "https://mastodon.example/@a/109" });
    const [url, init] = f.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe("https://mastodon.example/api/v1/statuses");
    expect(init.method).toBe("POST");
    expect(header(init, "Idempotency-Key")).toBe("idem-42");
    expect(header(init, "Authorization")).toBe("Bearer tok-1");
    expect(JSON.parse(init.body as string)).toEqual({ status: "Hello world", visibility: "public" });
    expect(init.redirect).toBe("error");
  });

  it("falls back to a constructed URL when the server returns none", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ id: "7" })));
    const r = await make().publish({ text: "x", idempotencyKey: "k" });
    expect(r.url).toBe("https://mastodon.example/statuses/7");
  });

  it("401 => ConnectorError, not retryable, outcome known", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "bad token" }, 401)));
    const err = (await make().publish({ text: "x", idempotencyKey: "k" }).catch((e) => e)) as ConnectorError;
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err.retryable).toBe(false);
    expect(err.unknownOutcome).toBe(false);
  });

  it("422 is permanent, 429/503 retryable", async () => {
    for (const [status, retryable] of [[422, false], [429, true], [503, true]] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => json({ error: "e" }, status)));
      const err = (await make().publish({ text: "x", idempotencyKey: "k" }).catch((e) => e)) as ConnectorError;
      expect(err.retryable).toBe(retryable);
    }
  });

  it("network error after sending => unknownOutcome true and retryable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("socket hang up"))));
    const err = (await make().publish({ text: "x", idempotencyKey: "k" }).catch((e) => e)) as ConnectorError;
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err.unknownOutcome).toBe(true);
    expect(err.retryable).toBe(true);
  });

  it("network error on a read is not an unknown outcome", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("down"))));
    const err = (await make().getStatus("1").catch((e) => e)) as ConnectorError;
    expect(err.unknownOutcome).toBe(false);
  });

  it("findByIdempotency matches the stripped HTML text of recent statuses", async () => {
    const f = vi.fn(async (url: URL) => {
      const u = String(url);
      if (u.endsWith("/verify_credentials")) return json({ id: "55", username: "me" });
      return json([
        { id: "1", content: "<p>Something else</p>", url: "https://m/1" },
        { id: "2", content: "<p>Hello &amp; welcome<br/>to   AURA</p>", url: "https://m/2" },
      ]);
    });
    vi.stubGlobal("fetch", f);
    const hit = await make().findByIdempotency!("Hello & welcome\nto AURA");
    expect(hit).toEqual({ externalId: "2", url: "https://m/2" });
    expect(String(f.mock.calls[1]![0])).toContain("/api/v1/accounts/55/statuses");
    expect(await make().findByIdempotency!("never posted")).toBeNull();
  });

  it("getStatus returns exists:false on 404 and metrics otherwise", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({}, 404)));
    expect(await make().getStatus("1")).toEqual({ exists: false });
    vi.stubGlobal("fetch", vi.fn(async () => json({ id: "1", url: "u", favourites_count: 3, reblogs_count: 2, replies_count: 1 })));
    expect((await make().getStatus("1")).metrics).toEqual({ favourites: 3, reblogs: 2, replies: 1 });
  });

  it("check reports the account label and failure status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ username: "aura" })));
    expect(await make().check()).toMatchObject({ ok: true, status: "operational", accountLabel: "@aura@mastodon.example" });
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "x" }, 401)));
    expect(await make().check()).toMatchObject({ ok: false, status: "restricted" });
  });

  it("rejects http:// non-localhost instance URLs and invalid URLs; allows http://localhost", () => {
    expect(() => createMastodonConnector({ instanceUrl: "http://mastodon.example", accessToken: "t" })).toThrow(ConnectorError);
    expect(() => createMastodonConnector({ instanceUrl: "not a url", accessToken: "t" })).toThrow(ConnectorError);
    expect(() => createMastodonConnector({ instanceUrl: "http://localhost:3000", accessToken: "t" })).not.toThrow();
  });
});

describe("isPrivateAddress", () => {
  it.each(["127.0.0.1", "10.0.0.1", "192.168.1.1", "172.16.0.1", "172.31.255.255", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fc00::1", "fd12::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "ff02::1"])(
    "%s is private",
    (ip) => expect(isPrivateAddress(ip)).toBe(true),
  );
  it.each(["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("%s is public", (ip) =>
    expect(isPrivateAddress(ip)).toBe(false),
  );
  it("treats garbage as private", () => {
    expect(isPrivateAddress("not-an-ip")).toBe(true);
    expect(isPrivateAddress("999.1.1.1")).toBe(true);
  });
});

describe("safeFetch", () => {
  it("rejects localhost, file:, credentials and private IP literals without fetching", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    await expect(safeFetch("http://localhost/")).rejects.toThrow();
    await expect(safeFetch("file:///etc/passwd")).rejects.toThrow(/http/);
    await expect(safeFetch("http://user:pw@example.com/")).rejects.toThrow(/credentials/);
    await expect(safeFetch("http://169.254.169.254/latest/meta-data")).rejects.toThrow();
    await expect(safeFetch("http://[::1]/")).rejects.toThrow();
    await expect(safeFetch("http://service.internal/")).rejects.toThrow();
    await expect(safeFetch("nonsense")).rejects.toThrow(/Invalid/);
    expect(f).not.toHaveBeenCalled();
  });

  it("re-validates redirect targets", async () => {
    const f = vi.fn(async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } }));
    vi.stubGlobal("fetch", f);
    await expect(safeFetch("http://93.184.216.34/")).rejects.toThrow(/not allowed/);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("returns text for an allowed content type and rejects others", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<p>hi</p>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })));
    expect(await safeFetch("http://93.184.216.34/")).toMatchObject({ status: 200, contentType: "text/html", text: "<p>hi</p>" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bin", { status: 200, headers: { "content-type": "application/octet-stream" } })));
    await expect(safeFetch("http://93.184.216.34/")).rejects.toThrow(/Unsupported content type/);
  });
});

describe("htmlToText", () => {
  it("strips scripts, styles, comments and tags, and decodes entities", () => {
    const html = `<html><head><style>.a{color:red}</style><script>alert("xss")</script></head>
      <body><!-- hidden --><h1>Title</h1><p>Hello &amp; welcome</p><script type="x">steal()</script><noscript>nojs</noscript></body></html>`;
    const text = htmlToText(html);
    expect(text).toContain("Title");
    expect(text).toContain("Hello & welcome");
    expect(text).not.toMatch(/alert|steal|color:red|hidden|nojs|</);
  });
  it("honours maxChars", () => {
    expect(htmlToText("<p>" + "a".repeat(100) + "</p>", 10)).toHaveLength(10);
  });
});
