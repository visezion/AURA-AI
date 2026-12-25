import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { availableUpdate, isNewer, latestRelease, parseVersion, readUpdateStatus, requestUpdate, resetReleaseCache, updaterReady } from "@/server/updates";

let dir: string;
const release = (tag: string, extra: Record<string, unknown> = {}) =>
  (async () => new Response(JSON.stringify({ tag_name: tag, name: `Aura ${tag}`, body: "notes", html_url: `https://github.com/x/y/releases/${tag}`, published_at: "2026-12-26T00:00:00Z", ...extra }), { status: 200 })) as unknown as typeof fetch;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "aura-update-"));
  process.env.AURA_UPDATE_DIR = dir;
  process.env.AURA_VERSION = "v1.0.4";
  resetReleaseCache();
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
  delete process.env.AURA_UPDATE_DIR;
  delete process.env.AURA_VERSION;
});

describe("versions", () => {
  it("compares release tags numerically and treats local builds as older", () => {
    expect(parseVersion("v1.0.12")).toEqual([1, 0, 12]);
    expect(parseVersion("local")).toBeNull();
    expect(isNewer("v1.0.12", "v1.0.9")).toBe(true);
    expect(isNewer("v1.0.9", "v1.0.12")).toBe(false);
    expect(isNewer("v1.0.9", "v1.0.9")).toBe(false);
    expect(isNewer("v1.1", "v1.0.99")).toBe(true);
    expect(isNewer("v1.0.1", "local")).toBe(true);
    expect(isNewer("v1.0.1", "dev")).toBe(true);
    expect(isNewer("nightly", "v1.0.1")).toBe(false);
  });
});

describe("release check", () => {
  it("reads the latest release, ignores drafts and treats 404 as no release", async () => {
    expect((await latestRelease({ force: true, fetchImpl: release("v1.0.5") })).release?.tag).toBe("v1.0.5");
    expect((await latestRelease({ force: true, fetchImpl: release("v1.0.6", { draft: true }) })).release).toBeNull();
    const none = (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
    expect((await latestRelease({ force: true, fetchImpl: none })).release).toBeNull();
    const down = (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch;
    const r = await latestRelease({ force: true, fetchImpl: down });
    expect(r.error).toContain("503");
  });

  const FEED = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">
  <entry><id>x/checkpoint-simple-app</id><updated>2026-12-26T09:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/x/y/releases/tag/checkpoint-simple-app"/><title>checkpoint</title><content type="html">x</content></entry>
  <entry><id>x/v1.0.92</id><updated>2026-12-25T23:33:09Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/x/y/releases/tag/v1.0.92"/>
    <title>Aura v1.0.92</title>
    <content type="html">&lt;h2&gt;What is new&lt;/h2&gt;
&lt;ul&gt;
&lt;li&gt;Fix &amp;amp; ship &lt;b&gt;fast&lt;/b&gt;&lt;/li&gt;
&lt;li&gt;Second&lt;/li&gt;
&lt;/ul&gt;</content></entry>
  <entry><id>x/v1.0.88</id><updated>2026-12-25T23:17:58Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/x/y/releases/tag/v1.0.88"/><title>Aura v1.0.88</title><content type="html">old</content></entry>
</feed>`;

  it("falls back to the public releases feed when the API is rate limited", async () => {
    const urls: string[] = [];
    const limited = (async (u: string) => {
      urls.push(String(u));
      return String(u).endsWith(".atom") ? new Response(FEED, { status: 200 }) : new Response("{}", { status: 403 });
    }) as unknown as typeof fetch;
    const r = await latestRelease({ force: true, fetchImpl: limited });
    expect(r.error).toBeNull();
    expect(r.release).toMatchObject({ tag: "v1.0.92", name: "Aura v1.0.92", url: "https://github.com/x/y/releases/tag/v1.0.92", publishedAt: "2026-12-25T23:33:09Z" });
    expect(r.release?.notes).toBe("## What is new\n\n- Fix & ship fast\n- Second");
    expect(urls.some((u) => u.includes("api.github.com"))).toBe(true);
    expect(await availableUpdate()).toMatchObject({ tag: "v1.0.92" });
  });

  it("reports the rate limit when the feed cannot be read either", async () => {
    const blocked = (async () => new Response("{}", { status: 403 })) as unknown as typeof fetch;
    const r = await latestRelease({ force: true, fetchImpl: blocked });
    expect(r.release).toBeNull();
    expect(r.error).toContain("rate limited");
  });
});

describe("banner", () => {
  it("announces a newer release on the first page after a restart", async () => {
    const real = globalThis.fetch;
    globalThis.fetch = release("v1.0.9");
    try {
      expect((await availableUpdate())?.tag).toBe("v1.0.9");
      process.env.AURA_VERSION = "v1.0.9";
      expect(await availableUpdate()).toBeNull();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("update requests", () => {
  it("refuses until the host updater is installed", async () => {
    expect((await updaterReady()).ok).toBe(false);
    const r = await requestUpdate("v1.0.5", "owner@example.com", release("v1.0.5"));
    expect(r.ok).toBe(false);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("writes one request for the newest, newer release and reports it as requested", async () => {
    await fs.writeFile(path.join(dir, "updater-installed"), "x");
    expect((await requestUpdate("v1.0.3", "a@b.c", release("v1.0.3"))).ok).toBe(false); // older than this server
    expect((await requestUpdate("v1.0.5", "a@b.c", release("v1.0.6"))).ok).toBe(false); // not the newest
    const ok = await requestUpdate("v1.0.6", "a@b.c", release("v1.0.6"));
    expect(ok).toEqual({ ok: true, tag: "v1.0.6" });
    const req = JSON.parse(await fs.readFile(path.join(dir, "request.json"), "utf8"));
    expect(req).toMatchObject({ tag: "v1.0.6", requestedBy: "a@b.c" });
    expect((await readUpdateStatus()).state).toBe("requested");
    const again = await requestUpdate("v1.0.6", "a@b.c", release("v1.0.6"));
    expect(again.ok).toBe(false);
    expect(!again.ok && again.message).toContain("already in progress");
  });

  it("shows the host updater's progress and refuses a second update while one runs", async () => {
    await fs.writeFile(path.join(dir, "updater-installed"), "x");
    expect((await readUpdateStatus()).state).toBe("idle");
    await fs.writeFile(path.join(dir, "status.json"), JSON.stringify({ state: "running", from: "v1.0.4", to: "v1.0.6", message: "Building" }));
    expect(await readUpdateStatus()).toMatchObject({ state: "running", to: "v1.0.6" });
    expect((await requestUpdate("v1.0.6", "a@b.c", release("v1.0.6"))).ok).toBe(false);
    await fs.writeFile(path.join(dir, "status.json"), JSON.stringify({ state: "succeeded", to: "v1.0.6" }));
    expect((await requestUpdate("v1.0.6", "a@b.c", release("v1.0.6"))).ok).toBe(true);
  });
});
