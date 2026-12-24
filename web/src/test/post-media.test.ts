import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db";
import { posts } from "@/db/schema";
import { createBlueskyConnector } from "@/server/connectors/bluesky";
import { createFacebookConnector } from "@/server/connectors/facebook";
import { createLinkedInConnector } from "@/server/connectors/linkedin";
import { createMastodonConnector } from "@/server/connectors/mastodon";
import { loadPostMedia, parsePostMedia, postMediaRef, withPostMedia } from "@/server/connectors/media";
import type { PublishMedia } from "@/server/connectors/types";
import { saveAsset } from "@/server/creative/storage";
import { createTestDb, makeOrg, makeProduct } from "./db";

vi.mock("server-only", () => ({}));
const { pickPostImage } = await import("@/server/creative/post-media");

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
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
const image = (size = 1000, over: Partial<PublishMedia> = {}): PublishMedia => ({
  assetId: 5,
  mime: "image/png",
  kind: "image",
  size,
  alt: "Headline image",
  width: 1200,
  height: 630,
  read: async (s, e) => new Uint8Array(e - s),
  ...over,
});
const video = (): PublishMedia => image(5000, { mime: "video/mp4", kind: "video" });

describe("media markers", () => {
  it("reads image and video markers and strips them", () => {
    expect(parsePostMedia("Hello\n\n[[image:7]]")).toEqual({ text: "Hello", assetId: 7 });
    expect(parsePostMedia("Hi [[video:3]] there").assetId).toBe(3);
    expect(postMediaRef("x [[video:3]]")).toEqual({ kind: "video", assetId: 3 });
    expect(postMediaRef("plain")).toBeNull();
  });
  it("replaces and removes the attachment", () => {
    expect(withPostMedia("Hi [[image:1]]", { kind: "video", assetId: 2 })).toBe("Hi\n\n[[video:2]]");
    expect(withPostMedia("Hi\n\n[[image:1]]", null)).toBe("Hi");
  });
});

describe("Mastodon media", () => {
  const make = () => createMastodonConnector({ instanceUrl: "https://m.example", accessToken: "T", poll: { attempts: 3, delayMs: 0 } });
  it("uploads to /api/v2/media with alt text and attaches media_ids", async () => {
    const calls = stubFetch((url) => (url.endsWith("/api/v2/media") ? json({ id: "9" }) : json({ id: "100", url: "https://m.example/@a/100" })));
    const r = await make().publish({ text: "hi", idempotencyKey: "k", media: image() });
    expect(calls[0]!.url).toBe("https://m.example/api/v2/media");
    const form = calls[0]!.init.body as FormData;
    expect(form.get("description")).toBe("Headline image");
    expect((form.get("file") as File).type).toBe("image/png");
    expect(JSON.parse(calls[1]!.init.body as string).media_ids).toEqual(["9"]);
    expect(r.mediaNote).toBe("attached");
  });
  it("polls a 202 upload until it is processed", async () => {
    let polls = 0;
    const calls = stubFetch((url) => {
      if (url.endsWith("/api/v2/media")) return json({ id: "9" }, 202);
      if (url.includes("/api/v1/media/9")) return polls++ < 1 ? json({}, 206) : json({ id: "9" });
      return json({ id: "100", url: "u" });
    });
    await make().publish({ text: "hi", idempotencyKey: "k", media: video() });
    expect(polls).toBe(2);
    expect(JSON.parse(calls.at(-1)!.init.body as string).media_ids).toEqual(["9"]);
  });
  it("posts text only when the upload is refused", async () => {
    const calls = stubFetch((url) => (url.endsWith("/api/v2/media") ? json({ error: "bad file" }, 422) : json({ id: "100", url: "u" })));
    const r = await make().publish({ text: "hi", idempotencyKey: "k", media: image() });
    expect(JSON.parse(calls[1]!.init.body as string).media_ids).toBeUndefined();
    expect(r.mediaNote).toMatch(/Posted without the image/);
  });
});

describe("Bluesky media", () => {
  const make = () => createBlueskyConnector({ service: "https://bsky.example", handle: "a.example", appPassword: "p" });
  const bsky = (calls: Call[]) =>
    stubFetch((url) => {
      if (url.includes("createSession")) return json({ accessJwt: "J", did: "did:plc:1", handle: "a.example" });
      if (url.includes("uploadBlob")) return json({ blob: { $type: "blob", ref: { $link: "bafy" }, mimeType: "image/png", size: 1000 } });
      return json({ uri: "at://did:plc:1/app.bsky.feed.post/abc" });
    });
  it("uploads the blob and embeds images with alt text", async () => {
    const calls = bsky([]);
    const r = await make().publish({ text: "hi", idempotencyKey: "k", media: image() });
    const up = calls.find((c) => c.url.includes("uploadBlob"))!;
    expect((up.init.headers as Record<string, string>)["Content-Type"]).toBe("image/png");
    const rec = JSON.parse(calls.at(-1)!.init.body as string).record;
    expect(rec.embed.$type).toBe("app.bsky.embed.images");
    expect(rec.embed.images[0].alt).toBe("Headline image");
    expect(rec.embed.images[0].aspectRatio).toEqual({ width: 1200, height: 630 });
    expect(r.mediaNote).toBe("attached");
  });
  it("skips images over 1,000,000 bytes and video, still posting", async () => {
    const calls = bsky([]);
    const big = await make().publish({ text: "hi", idempotencyKey: "k", media: image(1_000_001) });
    const vid = await make().publish({ text: "hi", idempotencyKey: "k2", media: video() });
    expect(calls.some((c) => c.url.includes("uploadBlob"))).toBe(false);
    expect(big.mediaNote).toMatch(/limit/);
    expect(vid.mediaNote).toMatch(/Posted without the video/);
  });
});

describe("LinkedIn media", () => {
  it("initializes the upload, PUTs the bytes and references the image URN", async () => {
    const calls = stubFetch((url, init) => {
      if (url.endsWith("/v2/userinfo")) return json({ sub: "abc", name: "N" });
      if (url.includes("/rest/images?action=initializeUpload")) return json({ value: { uploadUrl: "https://www.linkedin.com/dms-uploads/x", image: "urn:li:image:I1" } });
      if (url.startsWith("https://www.linkedin.com/dms-uploads/")) return new Response(null, { status: 201 });
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:1" } });
    });
    const r = await createLinkedInConnector({ accessToken: "T" }).publish({ text: "hi", idempotencyKey: "k", media: image() });
    expect(JSON.parse(calls[1]!.init.body as string).initializeUploadRequest.owner).toBe("urn:li:person:abc");
    expect(calls[2]!.init.method).toBe("PUT");
    expect(JSON.parse(calls[3]!.init.body as string).content.media).toEqual({ id: "urn:li:image:I1", altText: "Headline image" });
    expect(r.mediaNote).toBe("attached");
  });
  it("posts text only when the upload fails, and for video", async () => {
    const calls = stubFetch((url) => (url.endsWith("/v2/userinfo") ? json({ sub: "abc" }) : url.includes("/rest/images") ? json({ message: "no" }, 403) : new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:1" } })));
    const c = createLinkedInConnector({ accessToken: "T" });
    const r = await c.publish({ text: "hi", idempotencyKey: "k", media: image() });
    expect(JSON.parse(calls.at(-1)!.init.body as string).content).toBeUndefined();
    expect(r.mediaNote).toMatch(/Posted without the image/);
    expect((await c.publish({ text: "hi", idempotencyKey: "k", media: video() })).mediaNote).toMatch(/video/);
  });
});

describe("Facebook media", () => {
  const make = () => createFacebookConnector({ pageId: "P1", pageToken: "PT" });
  it("posts a photo with /photos and the caption", async () => {
    const calls = stubFetch((url) => (url.includes("/photos") ? json({ id: "ph1", post_id: "P1_9" }) : json({ permalink_url: "https://www.facebook.com/P1/posts/9" })));
    const r = await make().publish({ text: "caption", idempotencyKey: "k", media: image() });
    expect(calls[0]!.url).toContain("/P1/photos");
    const form = calls[0]!.init.body as FormData;
    expect(form.get("message")).toBe("caption");
    expect(r.externalId).toBe("P1_9");
    expect(r.mediaNote).toBe("attached");
  });
  it("uploads video through graph-video", async () => {
    const calls = stubFetch(() => json({ id: "v1" }));
    const r = await make().publish({ text: "cap", idempotencyKey: "k", media: video() });
    expect(calls[0]!.url).toContain("graph-video.facebook.com");
    expect(calls[0]!.url).toContain("/P1/videos");
    expect(r.externalId).toBe("v1");
  });
  it("falls back to a text post after a definite refusal", async () => {
    const calls = stubFetch((url) => (url.includes("/photos") ? json({ error: { message: "bad image" } }, 400) : json({ id: "t1" })));
    const r = await make().publish({ text: "caption", idempotencyKey: "k", media: image() });
    expect(calls.some((c) => c.url.endsWith("/P1/feed"))).toBe(true);
    expect(r.externalId).toBe("t1");
    expect(r.mediaNote).toMatch(/Posted without the image/);
  });
});

describe("assets and automatic picking", () => {
  let db: Db;
  let close: () => Promise<void>;
  let tmp: string;
  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aura-postmedia-"));
    process.env.AURA_DATA_DIR = tmp;
  });
  afterAll(async () => {
    await close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const png = (n: number) => new Uint8Array([137, 80, 78, 71, n]);

  it("loads only ready assets of the same organization, with alt text", async () => {
    const a = await makeOrg(db);
    const b = await makeOrg(db);
    const p = await makeProduct(db, a.id);
    const { asset } = await saveAsset(db, { organizationId: a.id, productId: p.id, kind: "og_image", title: "Big headline", ext: "png", bytes: png(1), width: 1200, height: 630, spec: {} });
    const m = await loadPostMedia(db, a.id, asset.id);
    expect(m).toMatchObject({ kind: "image", mime: "image/png", alt: "Big headline", size: 5 });
    expect(Array.from(await m.read(0, 5))).toEqual(Array.from(png(1)));
    await expect(loadPostMedia(db, b.id, asset.id)).rejects.toThrow(/not found/);
    await expect(loadPostMedia(db, a.id, asset.id, "video")).rejects.toThrow(/not a video/);
  });

  it("prefers a ready image that was not used recently", async () => {
    const org = await makeOrg(db, { autonomyLevel: 3 });
    const p = await makeProduct(db, org.id);
    const mk = (n: number) => saveAsset(db, { organizationId: org.id, productId: p.id, kind: "og_image", title: `img ${n}`, ext: "png", bytes: png(n), width: 1200, height: 630, spec: {} });
    const { asset: one } = await mk(10);
    const { asset: two } = await mk(11);
    await db.insert(posts).values({ organizationId: org.id, productId: p.id, channel: "mastodon", body: `hello\n\n[[image:${two.id}]]`, source: "template", status: "published" });
    const pick = await pickPostImage(db, org, p);
    expect(pick.media).toMatchObject({ assetId: one.id, generated: false });
  });

  it("renders a branded image when none exists, unless asset generation is not allowed", async () => {
    const org = await makeOrg(db, { autonomyLevel: 3 });
    const p = await makeProduct(db, org.id, { tagline: "Plan your week" });
    const r = await pickPostImage(db, org, p);
    expect(r.media?.generated).toBe(true);
    const loaded = await loadPostMedia(db, org.id, r.media!.assetId);
    expect(loaded.mime).toBe("image/png");

    const stopped = await makeOrg(db, { emergencyStop: true });
    const p2 = await makeProduct(db, stopped.id);
    const none = await pickPostImage(db, stopped, p2);
    expect(none.media).toBeNull();
    expect(none.note).toMatch(/not allowed/);
  });
});
