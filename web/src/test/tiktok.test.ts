import { afterEach, describe, expect, it, vi } from "vitest";
import { parsePostMedia } from "@/server/connectors/media";
import { CHUNK_BYTES, createTikTokConnector, planChunks, truncateCaption, TIKTOK_TOKEN_URL } from "@/server/connectors/tiktok";
import { ConnectorError, type PublishMedia } from "@/server/connectors/types";

vi.mock("server-only", () => ({}));
const { authorizeUrl, exchangeCode, newPending, redirectUriFor } = await import("@/server/oauth");
const { tiktokScopes } = await import("@/server/connectors/tiktok");

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
type Call = { url: string; init: RequestInit };
function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return handler(String(url), init ?? {});
    }),
  );
  return calls;
}
const hdr = (c: Call, n: string) => (c.init.headers as Record<string, string>)[n];
const body = (c: Call) => JSON.parse(c.init.body as string) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON bodies are inspected freely in tests
const video = (size: number, extra: Partial<PublishMedia> = {}): PublishMedia => ({ assetId: 1, mime: "video/mp4", size, read: async (s, e) => new Uint8Array(e - s), ...extra });
const UPLOAD = "https://open-upload.tiktokapis.com/video/?upload_id=1&upload_token=t";
const future = new Date(Date.now() + 3_600_000).toISOString();

const make = (over: Partial<Parameters<typeof createTikTokConnector>[0]> = {}) =>
  createTikTokConnector({
    clientKey: "ck",
    secrets: { clientSecret: "cs", accessToken: "AT", refreshToken: "RT", expiresAt: future },
    mode: "inbox",
    audited: false,
    poll: { attempts: 3, delayMs: 0 },
    sleep: async () => {},
    ...over,
  });

/** A TikTok that accepts init, chunk uploads and reports the given statuses in order. */
function happyTikTok(statuses: string[] = ["SEND_TO_USER_INBOX"], creator: Record<string, unknown> = { privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"] }) {
  let i = 0;
  return stubFetch((url, init) => {
    if (url.includes("/creator_info/query/")) return json({ data: creator, error: { code: "ok" } });
    if (url.includes("/video/init/")) return json({ data: { publish_id: "v_pub_file~v2-1.42", upload_url: UPLOAD }, error: { code: "ok" } });
    if (url === UPLOAD) {
      const range = (init.headers as Record<string, string>)["Content-Range"]!;
      const last = Number(range.split("-")[1]!.split("/")[0]) + 1 === Number(range.split("/")[1]);
      return new Response(null, { status: last ? 201 : 206 });
    }
    if (url.includes("/status/fetch/")) return json({ data: { status: statuses[Math.min(i++, statuses.length - 1)] }, error: { code: "ok" } });
    return json({}, 404);
  });
}

describe("TikTok OAuth", () => {
  it("authorize URL uses client_key, comma-separated scopes and the exact redirect; inbox by default, direct adds video.publish", () => {
    const redirect = redirectUriFor("tiktok", "https://aura.example.com");
    expect(redirect).toBe("https://aura.example.com/api/oauth/tiktok/callback");
    const u = new URL(authorizeUrl(newPending("tiktok", 1, 1, redirect), "CK"));
    expect(u.origin + u.pathname).toBe("https://www.tiktok.com/v2/auth/authorize/");
    expect(u.searchParams.get("client_key")).toBe("CK");
    expect(u.searchParams.get("client_id")).toBeNull();
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("scope")).toBe("user.info.basic,video.upload");
    expect(u.searchParams.get("redirect_uri")).toBe(redirect);
    expect(u.searchParams.get("state")).toBeTruthy();
    expect(u.searchParams.get("code_challenge")).toBeNull(); // PKCE is documented for mobile/desktop only
    expect(u.searchParams.get("disable_auto_auth")).toBe("1"); // consent page every time, so the account can be changed
    const d = new URL(authorizeUrl(newPending("tiktok", 1, 1, redirect, tiktokScopes("direct")), "CK"));
    expect(d.searchParams.get("scope")).toBe("user.info.basic,video.upload,video.publish");
  });

  it("exchanges the code with client_key and client_secret in the body and records both expiries", async () => {
    const calls = stubFetch(() => json({ access_token: "AT", refresh_token: "RT", expires_in: 7200, refresh_expires_in: 15552000, open_id: "o", scope: "user.info.basic", token_type: "Bearer" }));
    const t = await exchangeCode(newPending("tiktok", 1, 1, "https://aura.example.com/api/oauth/tiktok/callback"), "CODE", "ck", "cs");
    expect(calls[0]!.url).toBe(TIKTOK_TOKEN_URL);
    const b = new URLSearchParams(String(calls[0]!.init.body));
    expect(Object.fromEntries(b)).toMatchObject({ client_key: "ck", client_secret: "cs", code: "CODE", grant_type: "authorization_code" });
    expect(b.get("client_id")).toBeNull();
    expect(t).toMatchObject({ accessToken: "AT", refreshToken: "RT" });
    expect(Date.parse(t.refreshExpiresAt!)).toBeGreaterThan(Date.now() + 15_000_000_000);
  });

  it("reports TikTok's error text when no token comes back", async () => {
    stubFetch(() => json({ error: "invalid_request", error_description: "redirect_uri mismatch" }));
    await expect(exchangeCode(newPending("tiktok", 1, 1, "https://a.example/api/oauth/tiktok/callback"), "C", "ck", "cs")).rejects.toThrow(/redirect_uri mismatch/);
  });
});

describe("TikTok token refresh", () => {
  it("refreshes an expiring token, rotates the refresh token and persists it", async () => {
    const persist = vi.fn(async () => {});
    const calls = stubFetch((url) =>
      url === TIKTOK_TOKEN_URL
        ? json({ access_token: "AT2", refresh_token: "RT2", expires_in: 7200, refresh_expires_in: 15552000 })
        : json({ data: { user: { display_name: "Ada" } }, error: { code: "ok" } }),
    );
    const c = make({ secrets: { clientSecret: "cs", accessToken: "OLD", refreshToken: "RT", expiresAt: new Date(Date.now() - 1000).toISOString() }, persist });
    const h = await c.check();
    expect(h.ok).toBe(true);
    const b = new URLSearchParams(String(calls[0]!.init.body));
    expect(Object.fromEntries(b)).toMatchObject({ grant_type: "refresh_token", refresh_token: "RT", client_key: "ck", client_secret: "cs" });
    expect(hdr(calls[1]!, "Authorization")).toBe("Bearer AT2");
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "AT2", refreshToken: "RT2" }));
  });
});

describe("TikTok check", () => {
  it("verifies the token with user info", async () => {
    const calls = stubFetch(() => json({ data: { user: { display_name: "Ada", open_id: "o" } }, error: { code: "ok", message: "" } }));
    const h = await make().check();
    expect(h).toMatchObject({ ok: true, status: "operational" });
    expect(h.accountLabel).toContain("Ada");
    expect(h.accountLabel).toContain("inbox");
    expect(calls[0]!.url).toBe("https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name");
    expect(hdr(calls[0]!, "Authorization")).toBe("Bearer AT");
  });

  it("reports a rejected token as restricted and an error body even on HTTP 200", async () => {
    stubFetch(() => json({ error: { code: "access_token_invalid", message: "bad" } }, 401));
    const h = await make().check();
    expect(h).toMatchObject({ ok: false, status: "restricted" });
    expect(h.error).toMatch(/Reconnect/);
  });
});

describe("TikTok publishing", () => {
  it("refuses a text-only post with a clear message and sends nothing", async () => {
    const calls = stubFetch(() => json({}));
    const err = (await make().publish({ text: "hello", idempotencyKey: "k" }).catch((e) => e)) as ConnectorError;
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err.message).toBe("TikTok needs a video; generate one in Creative Studio and attach it to the post.");
    expect(err.retryable).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("plans chunks like the docs: whole under 10 MB, floor(size/chunk) with trailing bytes in the last chunk", () => {
    expect(planChunks(3_000_000)).toEqual({ chunkSize: 3_000_000, count: 1 });
    expect(planChunks(CHUNK_BYTES)).toEqual({ chunkSize: CHUNK_BYTES, count: 1 });
    expect(planChunks(50_000_123)).toEqual({ chunkSize: CHUNK_BYTES, count: 5 });
    expect(() => planChunks(0)).toThrow();
  });

  it("inbox: init without a caption, chunked PUT with Content-Range, then status poll", async () => {
    const calls = happyTikTok(["PROCESSING_UPLOAD", "SEND_TO_USER_INBOX"]);
    const size = 25_000_000;
    const r = await make().publish({ text: "caption", idempotencyKey: "k", media: video(size) });
    expect(r.externalId).toBe("v_pub_file~v2-1.42");
    const init = calls[0]!;
    expect(init.url).toBe("https://open.tiktokapis.com/v2/post/publish/inbox/video/init/");
    expect(body(init)).toEqual({ source_info: { source: "FILE_UPLOAD", video_size: size, chunk_size: CHUNK_BYTES, total_chunk_count: 2 } });
    const puts = calls.filter((c) => c.url === UPLOAD);
    expect(puts.map((p) => p.init.method)).toEqual(["PUT", "PUT"]);
    expect(hdr(puts[0]!, "Content-Range")).toBe(`bytes 0-${CHUNK_BYTES - 1}/${size}`);
    expect(hdr(puts[1]!, "Content-Range")).toBe(`bytes ${CHUNK_BYTES}-${size - 1}/${size}`);
    expect(hdr(puts[1]!, "Content-Length")).toBe(String(size - CHUNK_BYTES));
    expect(hdr(puts[0]!, "Content-Type")).toBe("video/mp4");
    expect(calls.filter((c) => c.url.includes("/status/fetch/"))).toHaveLength(2);
    expect(body(calls.find((c) => c.url.includes("/status/fetch/"))!)).toEqual({ publish_id: "v_pub_file~v2-1.42" });
  });

  it("direct, not audited: queries creator info first and forces SELF_ONLY even when public is offered", async () => {
    const calls = happyTikTok(["PUBLISH_COMPLETE"]);
    await make({ mode: "direct", audited: false }).publish({ text: "My video", idempotencyKey: "k", media: video(2_000_000) });
    expect(calls[0]!.url).toContain("/creator_info/query/");
    const init = calls[1]!;
    expect(init.url).toBe("https://open.tiktokapis.com/v2/post/publish/video/init/");
    expect(body(init).post_info).toMatchObject({ privacy_level: "SELF_ONLY", title: "My video", brand_content_toggle: false, brand_organic_toggle: false });
    expect(body(init).source_info).toEqual({ source: "FILE_UPLOAD", video_size: 2_000_000, chunk_size: 2_000_000, total_chunk_count: 1 });
  });

  it("direct, audited: uses a public level only when TikTok offers it", async () => {
    let calls = happyTikTok(["PUBLISH_COMPLETE"]);
    await make({ mode: "direct", audited: true }).publish({ text: "x", idempotencyKey: "k", media: video(1_000_000) });
    expect(body(calls[1]!).post_info.privacy_level).toBe("PUBLIC_TO_EVERYONE");
    calls = happyTikTok(["PUBLISH_COMPLETE"], { privacy_level_options: ["SELF_ONLY"] });
    await make({ mode: "direct", audited: true }).publish({ text: "x", idempotencyKey: "k", media: video(1_000_000) });
    expect(body(calls[1]!).post_info.privacy_level).toBe("SELF_ONLY");
  });

  it("direct: refuses a video longer than the account's limit", async () => {
    happyTikTok(["PUBLISH_COMPLETE"], { privacy_level_options: ["SELF_ONLY"], max_video_post_duration_sec: 60 });
    await expect(make({ mode: "direct" }).publish({ text: "x", idempotencyKey: "k", media: video(1_000_000, { durationMs: 90_000 }) })).rejects.toThrow(/60 seconds/);
  });

  it("truncates the caption to 2,200 UTF-16 units without splitting an emoji", () => {
    const long = "a".repeat(2199) + "🚀🚀";
    const t = truncateCaption(long);
    expect(t.length).toBeLessThanOrEqual(2200);
    expect(t.endsWith("…")).toBe(true);
    expect(t).not.toMatch(/[\ud800-\udbff]…$/);
    expect(truncateCaption("short")).toBe("short");
  });

  it("direct sends the truncated caption", async () => {
    const calls = happyTikTok(["PUBLISH_COMPLETE"]);
    await make({ mode: "direct" }).publish({ text: "z".repeat(3000), idempotencyKey: "k", media: video(1_000_000) });
    expect((body(calls[1]!).post_info.title as string).length).toBe(2200);
  });

  it("unaudited-client refusal is explained and not retried", async () => {
    stubFetch((url) => (url.includes("/creator_info/query/") ? json({ data: { privacy_level_options: ["SELF_ONLY"] }, error: { code: "ok" } }) : json({ error: { code: "unaudited_client_can_only_post_to_private_accounts", message: "no" } }, 403)));
    const err = (await make({ mode: "direct" }).publish({ text: "x", idempotencyKey: "k", media: video(1_000_000) }).catch((e) => e)) as ConnectorError;
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/audit/);
  });

  it("a failed processing status is an error with TikTok's reason", async () => {
    happyTikTok(["FAILED"]);
    const err = (await make().publish({ text: "x", idempotencyKey: "k", media: video(1_000_000) }).catch((e) => e)) as ConnectorError;
    expect(err.message).toMatch(/TikTok could not process the video/);
    expect(err.unknownOutcome).toBe(false);
  });

  it("when the status never settles it is an unknown outcome (no blind second upload)", async () => {
    const calls = happyTikTok(["PROCESSING_UPLOAD"]);
    const err = (await make().publish({ text: "x", idempotencyKey: "k", media: video(1_000_000) }).catch((e) => e)) as ConnectorError;
    expect(err.unknownOutcome).toBe(true);
    expect(calls.filter((c) => c.url.includes("/status/fetch/"))).toHaveLength(3); // bounded by poll.attempts
    expect(calls.filter((c) => c.url.includes("/video/init/"))).toHaveLength(1);
  });

  it("by default waits about two minutes for TikTok to finish processing (it often takes more than half a minute)", async () => {
    // Fifteen "still processing" answers (75 s at the default pace) used to end in "TikTok has not confirmed it yet".
    happyTikTok([...Array(15).fill("PROCESSING_UPLOAD"), "SEND_TO_USER_INBOX"]);
    const waits: number[] = [];
    const r = await make({ poll: undefined, sleep: async (ms) => void waits.push(ms) }).publish({ text: "x", idempotencyKey: "k", media: video(1_000_000) });
    expect(r.externalId).toBe("v_pub_file~v2-1.42");
    expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(60_000);
    // ...and still gives up inside the five-minute job timeout.
    happyTikTok(["PROCESSING_UPLOAD"]);
    const total: number[] = [];
    const err = (await make({ poll: undefined, sleep: async (ms) => void total.push(ms) }).publish({ text: "x", idempotencyKey: "k", media: video(1_000_000) }).catch((e) => e)) as ConnectorError;
    expect(err.unknownOutcome).toBe(true);
    expect(total.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(180_000);
  });

  it("an interrupted chunk upload is retryable and not marked as possibly posted", async () => {
    stubFetch((url) => {
      if (url.includes("/video/init/")) return json({ data: { publish_id: "p", upload_url: UPLOAD }, error: { code: "ok" } });
      throw new TypeError("network");
    });
    const err = (await make().publish({ text: "x", idempotencyKey: "k", media: video(1_000_000) }).catch((e) => e)) as ConnectorError;
    expect(err.retryable).toBe(true);
    expect(err.unknownOutcome).toBe(false);
  });
});

describe("post video reference", () => {
  it("reads [[video:ID]] from the post text and removes it from the caption", () => {
    expect(parsePostMedia("Watch this [[video:12]]\n#tag")).toEqual({ text: "Watch this \n#tag".replace(/[ \t]+\n/g, "\n"), assetId: 12 });
    expect(parsePostMedia("no video here")).toEqual({ text: "no video here", assetId: null });
  });
});
