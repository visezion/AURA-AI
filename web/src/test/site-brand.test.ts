import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { isNeutral, ownSiteUrl, parseColor, parsePage, pickColors, pickFonts } from "@/server/creative/site-brand";
import { buildTimelineArgs, planAdTimeline, SCENE_TRANSITIONS } from "@/server/creative/video";
import { fallbackAdScenes, normalizeScenes, writeAdScript } from "@/server/creative/copy";
import { ensureSiteBrand, importSiteBrand } from "@/server/creative/site-brand";

const m = vi.hoisted(() => ({ runAI: vi.fn() }));
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => m.runAI(...a) }));

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

const HTML = `<!doctype html><html><head>
<title>YAVUKO | Real life</title>
<meta name="theme-color" content="#090c11">
<meta property="og:image" content="img/hero.webp">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' fill='%23090c11'/%3E%3Cpath d='m12 14z' fill='%23ffb32c'/%3E%3C/svg%3E">
<link href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@700;800&family=Inter:wght@400;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="css/hub.css?v=8">
</head><body><header class="site-header"><a class="brand">YAVUKO</a></header>
<img class="platform-logo" src="img/platforms/xbox.svg" alt="">
</body></html>`;
const CSS = `:root{--bg:#090c11;--surface:#11161f;--text:#f4f3ef;--muted:#9ca4af;--amber:#ffb32c;--red:#ee243b;--sans:Inter,Arial,sans-serif;--display:'Barlow Condensed','Arial Narrow',Impact,sans-serif}
.btn{background:var(--amber);color:var(--bg)}.tag{color:var(--amber)}.x{border-color:var(--amber)}.y{fill:var(--amber)}.z{outline-color:var(--amber)}.k{color:var(--amber)}.l{background:var(--amber)}.m{color:var(--amber)}.n{caret-color:var(--amber)}.alert{color:var(--red)}
h1{font-family:var(--display)}body{font-family:var(--sans);background:var(--bg)}`;

describe("colours", () => {
  it("parses hex and rgb, skips transparent ones", () => {
    expect(parseColor("#FB3")).toBe("#ffbb33");
    expect(parseColor("#ffb32c")).toBe("#ffb32c");
    expect(parseColor("#ffffff1c")).toBeNull();
    expect(parseColor("rgb(255, 179, 44)")).toBe("#ffb32c");
    expect(parseColor("rgba(0,0,0,.2)")).toBeNull();
    expect(parseColor("red")).toBeNull();
    expect(isNeutral("#9ca4af")).toBe(true);
    expect(isNeutral("#ffb32c")).toBe(false);
  });

  it("takes the most used brand variable as primary and a dark theme colour as background", () => {
    const c = pickColors({ css: CSS, html: HTML, themeColor: "#090c11" });
    expect(c.primary).toBe("#ffb32c");
    expect(c.background).toBe("#090c11");
    expect(c.accent).toBeUndefined(); // red is used too little to be a second brand colour
  });

  it("counts the logo's colours and a saturated theme colour", () => {
    const c = pickColors({ css: Array.from({ length: 8 }, (_, i) => `.c${i}{color:#2563eb}`).join(""), html: "", themeColor: "#16a34a", logoSvg: "<svg><path fill='#16a34a'/></svg>" });
    expect(c.primary).toBe("#16a34a");
    expect(c.accent).toBe("#2563eb");
  });
});

describe("page", () => {
  it("finds the inline SVG logo, the social image, fonts and stylesheets, and ignores platform badges", () => {
    const p = parsePage(HTML, "https://yavuko.com/");
    expect(p.logo?.startsWith("data:image/svg+xml")).toBe(true);
    expect(p.hero).toBe("https://yavuko.com/img/hero.webp");
    expect(p.fontFamilies).toEqual(["Barlow Condensed", "Inter"]);
    expect(p.stylesheets).toContain("https://yavuko.com/css/hub.css?v=8");
    expect(p.themeColor).toBe("#090c11");
    expect(p.siteName).toBe("YAVUKO");
  });

  it("prefers a JSON-LD logo, then a header logo image over app icons", () => {
    const ld = parsePage(`<head><script type="application/ld+json">{"@type":"Organization","logo":{"@type":"ImageObject","url":"/brand/logo.png"}}</script><link rel="apple-touch-icon" href="/touch.png"></head>`, "https://acme.test/");
    expect(ld.logo).toBe("https://acme.test/brand/logo.png");
    const hdr = parsePage(`<head><link rel="apple-touch-icon" href="/touch.png"></head><body><header><img src="/img/partner-logo.png" class="partner-logo"><img src="/img/acme-logo.svg" alt="Acme logo"></header>`, "https://acme.test/");
    expect(hdr.logo).toBe("https://acme.test/img/acme-logo.svg");
    const icon = parsePage(`<head><link rel="apple-touch-icon" href="/touch.png"><link rel="icon" href="/favicon.ico"></head>`, "https://acme.test/");
    expect(icon.logo).toBe("https://acme.test/touch.png");
  });

  it("picks heading and body typefaces the page loads", () => {
    expect(pickFonts(CSS, ["Barlow Condensed", "Inter"])).toEqual({ heading: "Barlow Condensed", body: "Inter", generic: "sans" });
    expect(pickFonts("body{font-family:'Merriweather',Georgia,serif}", ["Merriweather"]).generic).toBe("serif");
    expect(pickFonts("", []).heading).toBeUndefined();
  });

  it("does not read colours from platform pages", async () => {
    expect((await ownSiteUrl("https://www.linkedin.com/company/acme")).url).toBeNull();
    expect((await ownSiteUrl("https://apps.apple.com/app/id1")).why).toMatch(/not the product's own site/);
    expect((await ownSiteUrl("not a url")).url).toBeNull();
    expect((await ownSiteUrl("https://acme.github.io/tool")).url).toBe("https://acme.github.io/tool");
  });

  it("notes a missing website and leaves products without one untouched", async () => {
    const org = await makeOrg(db);
    const p = await makeProduct(db, org.id, { url: "" });
    expect(await ensureSiteBrand(db, p)).toBe(p);
    const r = await importSiteBrand(db, p);
    expect(r.ok).toBe(false);
    expect(r.product.brand.importNote).toMatch(/no website/);
  });
});

describe("ad timeline", () => {
  const scenes = normalizeScenes([
    { kind: "solution", headline: "Your next life starts tonight", caption: "A life simulation set in real cities." },
    { kind: "problem", headline: "Tired of the same old towns?", caption: "Most life sims build made-up places." },
    { kind: "feature", headline: "Play in your browser", caption: "No launcher, no long install." },
    { kind: "feature", headline: "Start your story", caption: "Play free today." },
  ]);

  it("forces a hook first and a call to action last", () => {
    expect(scenes.map((s) => s.kind)).toEqual(["hook", "problem", "feature", "cta"]);
    const fb = fallbackAdScenes({ name: "Acme", tagline: "Plan faster", description: "Acme plans your week. It syncs teams.", audience: "small teams", url: "https://acme.test" }, ["Plans weekly"]);
    expect(fb[0]!.kind).toBe("hook");
    expect(fb.at(-1)!.kind).toBe("cta");
    expect(fb.some((s) => s.kind === "feature")).toBe(true);
  });

  it("builds text in two steps per scene, varies scene transitions and keeps cues in step with the video", () => {
    const plan = planAdTimeline(scenes);
    expect(plan.items).toHaveLength(scenes.length * 2);
    expect(plan.cues).toHaveLength(scenes.length);
    expect(plan.cues.at(-1)!.end).toBe(plan.totalS);
    for (let i = 1; i < plan.cues.length; i++) expect(plan.cues[i]!.start).toBeCloseTo(plan.cues[i - 1]!.end, 5);
    expect(plan.totalS).toBeGreaterThan(12);
    expect(plan.totalS).toBeLessThan(45);
    expect(plan.cues[1]!.text).toBe("Tired of the same old towns? Most life sims build made-up places.");
    const sceneEntries = plan.items.filter((_, i) => i % 2 === 0).slice(1).map((x) => x.transition);
    expect(new Set(sceneEntries).size).toBe(sceneEntries.length);
    expect(sceneEntries.every((t) => (SCENE_TRANSITIONS as readonly string[]).includes(t!))).toBe(true);

    const args = buildTimelineArgs(plan.items.map((_, i) => `/t/${i}.png`), "/t/out.mp4", plan.items);
    const graph = args[args.indexOf("-filter_complex") + 1]!;
    const offsets = [...graph.matchAll(/offset=([\d.]+)/g)].map((x) => Number(x[1]));
    expect(offsets).toHaveLength(plan.items.length - 1);
    expect(offsets.every((o, i) => i === 0 || o > offsets[i - 1]!)).toBe(true);
    expect(args.filter((a) => a === "-i")).toHaveLength(plan.items.length);
    expect(() => buildTimelineArgs(["/t/0.png"], "/t/o.mp4", plan.items.slice(0, 1))).toThrow();
  });
});

describe("ad script", () => {
  it("is personal to the product and never keeps numbers that are not facts", async () => {
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id, { name: "Acme", tagline: "Plan faster", description: "Acme plans your week in 5 minutes.", audience: "busy team leads", tone: "warm", url: "https://acme.test" });
    const reply = (caption: string) => ({
      ok: true,
      text: "",
      model: "m",
      provider: "p",
      costMicros: 2,
      data: { scenes: [
        { kind: "hook", headline: "Your week, sorted", caption: "Plan the whole week before your coffee cools." },
        { kind: "solution", headline: "Meet Acme", caption },
        { kind: "feature", headline: "Less busywork", caption: "Acme lays out the week for you." },
        { kind: "cta", headline: "Try it", caption: "Start at acme.test." },
      ] },
    });
    m.runAI.mockResolvedValueOnce(reply("Trusted by 4,000 teams."));
    const bad = await writeAdScript(db, { organizationId: org.id, product, features: [], angle: "outcome" });
    expect(bad.note).toMatch(/numbers/);
    expect(bad.scenes[0]!.kind).toBe("hook");
    const call = m.runAI.mock.calls.at(-1)![1] as { system: string; prompt: string };
    expect(call.system).toContain("busy team leads");
    expect(call.system).toContain("warm");
    expect(call.system).toContain("acme.test");
    expect(call.prompt).toContain("Open on the result the audience wants");
    m.runAI.mockResolvedValueOnce(reply("Plans your week in 5 minutes."));
    const good = await writeAdScript(db, { organizationId: org.id, product, features: [] });
    expect(good.usedAi).toBe(true);
    expect(good.note).toBeUndefined();
    expect(good.scenes[1]!.caption).toContain("5 minutes");
    expect(good.angle).toBe("pain");
  });
});
