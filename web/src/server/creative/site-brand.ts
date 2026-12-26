import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { products, type Product } from "@/db/schema";
import { safeFetch, safeFetchBytes } from "../safe-fetch";
import { contrast, isHexColor, type Brand, type BrandFont } from "./brand";
import { orgDir, saveAsset, sha256Of } from "./storage";
import { ffmpegAvailable, ffmpegBinary, runProcess } from "./video";

/**
 * Brand import: reads a product's own website (theme colour, CSS colour variables, fonts, logo, social image) so
 * images and videos look like the product rather than a template. Only public pages are fetched (safeFetch rules),
 * and everything read from them is data: colours and files, never instructions.
 */

/* ------------------------------------------------------------------ */
/* Colours                                                              */
/* ------------------------------------------------------------------ */

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");

/** "#abc", "#aabbcc", "#aabbccdd" (mostly opaque) or rgb()/rgba() to "#rrggbb"; null for anything else. */
export function parseColor(raw: string): string | null {
  const v = raw.trim().toLowerCase();
  let m = v.match(/^#([0-9a-f]{3})$/);
  if (m) return `#${m[1]!.split("").map((c) => c + c).join("")}`;
  m = v.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/);
  if (m) return m[2] && parseInt(m[2], 16) < 128 ? null : `#${m[1]}`;
  m = v.match(/^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
  if (m) {
    const a = m[4] ? (m[4].endsWith("%") ? Number(m[4].slice(0, -1)) / 100 : Number(m[4])) : 1;
    if (!(a >= 0.5)) return null;
    return `#${hex2(Number(m[1]))}${hex2(Number(m[2]))}${hex2(Number(m[3]))}`;
  }
  return null;
}

export function hsl(hex: string): { h: number; s: number; l: number } {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + (g < b ? 6 : 0)) * 60 : max === g ? ((b - r) / d + 2) * 60 : ((r - g) / d + 4) * 60;
  return { h, s, l };
}

/** Greys, near-black and near-white: page chrome, not brand colours. */
export const isNeutral = (hex: string) => {
  const { s, l } = hsl(hex);
  return s < 0.28 || l < 0.12 || l > 0.93;
};
const hueGap = (a: string, b: string) => {
  const d = Math.abs(hsl(a).h - hsl(b).h) % 360;
  return Math.min(d, 360 - d);
};

const COLOR_TOKEN = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]{5,40}\)/g;
const BRAND_NAME = /primary|brand|accent|main|cta|highlight|theme|key/i;
const BG_NAME = /^(bg|background|page-?bg|body-?bg|color-?bg|bg-?color|base-?bg|canvas)$/i;

export type ColorPick = { primary?: string; accent?: string; background?: string };

/** Picks brand colours from a site's CSS and HTML: used colour variables count most, then repeated colours. */
export function pickColors(input: { css: string; html: string; themeColor?: string; logoSvg?: string }): ColorPick {
  const { css, html } = input;
  const all = `${css}\n${html}`;
  const weights = new Map<string, number>();
  const add = (c: string | null, w: number) => {
    if (c && !isNeutral(c)) weights.set(c, (weights.get(c) ?? 0) + w);
  };
  let background: string | undefined;
  const varColors = new Map<string, string>();
  for (const m of css.matchAll(/--([\w-]+)\s*:\s*([^;{}]+)/g)) {
    const c = parseColor(m[2]!);
    if (c && !varColors.has(m[1]!)) varColors.set(m[1]!, c);
  }
  for (const [name, c] of varColors) {
    if (!background && BG_NAME.test(name)) background = c;
    const uses = all.split(`var(--${name}`).length - 1;
    add(c, (1 + uses) * (BRAND_NAME.test(name) ? 3 : 1));
  }
  // Raw colours outside variable definitions.
  const withoutVars = css.replace(/--[\w-]+\s*:\s*[^;{}]+/g, "");
  const styleAttrs = [...html.matchAll(/style\s*=\s*"([^"]*)"/gi)].map((m) => m[1]).join(";");
  for (const m of `${withoutVars}\n${styleAttrs}`.matchAll(COLOR_TOKEN)) add(parseColor(m[0]), 1);
  for (const m of (input.logoSvg ?? "").matchAll(COLOR_TOKEN)) add(parseColor(m[0]), 12);
  const theme = input.themeColor ? parseColor(input.themeColor) : null;
  if (theme) {
    if (isNeutral(theme)) background ??= theme;
    else add(theme, 15);
  }
  if (!background) {
    const body = css.match(/(?:^|[}\s,])(?:html|body)\s*(?:,[^{]*)?\{[^}]*?background(?:-color)?\s*:\s*([^;}]+)/i);
    const c = body ? parseColor(body[1]!.trim().split(/\s+/)[0]!) : null;
    if (c && (hsl(c).l < 0.15 || hsl(c).l > 0.9)) background = c;
  }
  const ranked = [...weights.entries()].sort((a, b) => b[1] - a[1]);
  const top = ranked[0];
  if (!top) return background ? { background } : {};
  const second = ranked.find(([c, w]) => c !== top[0] && hueGap(c, top[0]) >= 30 && w >= top[1] * 0.25);
  return { primary: top[0], accent: second?.[0], background };
}

/* ------------------------------------------------------------------ */
/* Page parsing                                                         */
/* ------------------------------------------------------------------ */

const attr = (tag: string, name: string) => tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"))?.slice(2).find((x) => x !== undefined);
const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const abs = (href: string | undefined, base: string) => {
  if (!href) return undefined;
  const h = decode(href.trim());
  if (h.startsWith("data:")) return h;
  try {
    const u = new URL(h, base);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
};
function metaContent(html: string, key: string): string | undefined {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const t = m[0];
    if ((attr(t, "name") ?? attr(t, "property") ?? "").toLowerCase() === key) return attr(t, "content") ? decode(attr(t, "content")!) : undefined;
  }
  return undefined;
}

const NOT_OUR_LOGO = /platform|partner|client|customer|payment|store|badge|sponsor|press|award|app-?store|google-?play|social|avatar|flag/i;

export type SitePage = {
  siteName?: string;
  themeColor?: string;
  logo?: string;
  hero?: string;
  stylesheets: string[];
  inlineCss: string;
  fontFamilies: string[];
};

/** Reads brand hints from a page's HTML. URLs are absolute (or data: URIs for inline icons). */
export function parsePage(html: string, baseUrl: string): SitePage {
  const head = html.slice(0, 400_000);
  const links = [...head.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const rel = (t: string) => (attr(t, "rel") ?? "").toLowerCase();
  const stylesheets = links.filter((t) => rel(t).split(/\s+/).includes("stylesheet")).map((t) => abs(attr(t, "href"), baseUrl)).filter((u): u is string => !!u && !u.startsWith("data:"));
  const inlineCss = [...head.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n");

  const fontFamilies: string[] = [];
  for (const u of stylesheets) {
    if (!/^https:\/\/fonts\.googleapis\.com\/css2?\?/.test(u)) continue;
    for (const f of new URL(u).searchParams.getAll("family")) {
      for (const fam of f.split("|")) {
        const name = fam.split(":")[0]!.replace(/\+/g, " ").trim();
        if (name && !fontFamilies.includes(name)) fontFamilies.push(name);
      }
    }
  }

  // Logo: JSON-LD logo, then a logo image in the header, then app icons.
  let logo: string | undefined;
  for (const m of head.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    const l = m[1]!.match(/"logo"\s*:\s*(?:"([^"]+)"|\{[^}]*?"url"\s*:\s*"([^"]+)")/);
    if (l) {
      logo = abs(l[1] ?? l[2], baseUrl);
      if (logo) break;
    }
  }
  if (!logo) {
    const header = head.match(/<header\b[\s\S]*?<\/header>/i)?.[0] ?? "";
    const imgs = [...header.matchAll(/<img\b[^>]*>/gi), ...head.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
    const pick = imgs.find((t) => {
      const hint = `${attr(t, "class") ?? ""} ${attr(t, "id") ?? ""} ${attr(t, "alt") ?? ""} ${attr(t, "src") ?? ""}`;
      return /logo|brand/i.test(hint) && !NOT_OUR_LOGO.test(hint);
    });
    logo = abs(pick ? attr(pick, "src") : undefined, baseUrl);
  }
  if (!logo) {
    const touch = links.find((t) => rel(t).includes("apple-touch-icon"));
    const icons = links.filter((t) => /(^|\s)icon(\s|$)/.test(rel(t)));
    const svg = icons.find((t) => /svg/i.test(attr(t, "type") ?? "") || /\.svg(\?|$)|^data:image\/svg/i.test(attr(t, "href") ?? ""));
    const size = (t: string) => Number((attr(t, "sizes") ?? "").split("x")[0]) || 0;
    const png = icons.filter((t) => !/\.ico(\?|$)/i.test(attr(t, "href") ?? "")).sort((a, b) => size(b) - size(a))[0];
    logo = abs(attr(touch ?? svg ?? png ?? "", "href"), baseUrl);
  }

  const hero = abs(metaContent(head, "og:image") ?? metaContent(head, "twitter:image") ?? metaContent(head, "og:image:url"), baseUrl);
  const title = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const siteName = (metaContent(head, "og:site_name") ?? (title ? decode(title).split(/\s[|–—-]\s/)[0] : undefined))?.replace(/\s+/g, " ").trim().slice(0, 80);
  return { siteName, themeColor: metaContent(head, "theme-color"), logo, hero: hero?.startsWith("data:") ? undefined : hero, stylesheets, inlineCss, fontFamilies };
}

/** Heading and body families from CSS variables and rules, limited to families the page loads from Google Fonts. */
export function pickFonts(css: string, families: string[]): { heading?: string; body?: string; generic: "sans" | "serif" | "mono" } {
  const first = (decl: string) => decl.split(",")[0]!.replace(/["']/g, "").trim();
  const known = (name: string | undefined) => (name ? families.find((f) => f.toLowerCase() === name.toLowerCase()) : undefined);
  const varFont = (re: RegExp) => {
    for (const m of css.matchAll(/--([\w-]+)\s*:\s*([^;{}]+)/g)) if (re.test(m[1]!)) {
      const f = known(first(m[2]!));
      if (f) return { f, decl: m[2]! };
    }
    return undefined;
  };
  const rule = (sel: RegExp) => {
    for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      if (!sel.test(m[1]!)) continue;
      const d = m[2]!.match(/font-family\s*:\s*([^;]+)/i)?.[1];
      if (d && !d.startsWith("var(")) {
        const f = known(first(d));
        if (f) return { f, decl: d };
      }
    }
    return undefined;
  };
  const heading = varFont(/display|heading|headline|title/i) ?? rule(/(^|[\s,])h1\b/i);
  const body = varFont(/^(sans|body|font|text|base|font-?sans|font-?body)$/i) ?? rule(/(^|[\s,}])(body|html)\s*$/i);
  const decl = (body ?? heading)?.decl ?? "";
  const generic = /monospace/i.test(decl) ? "mono" : /(^|,)\s*serif\b/i.test(decl) && !/sans-serif/i.test(decl) ? "serif" : "sans";
  return { heading: heading?.f ?? families[0], body: body?.f ?? (families.length > 1 ? families[1] : families[0]), generic };
}

/* ------------------------------------------------------------------ */
/* Where the product's own site is                                       */
/* ------------------------------------------------------------------ */

const PLATFORM_HOSTS = /(^|\.)(gitlab\.com|bitbucket\.org|npmjs\.com|pypi\.org|apps\.apple\.com|play\.google\.com|linktr\.ee|medium\.com|x\.com|twitter\.com|facebook\.com|instagram\.com|linkedin\.com|youtube\.com|tiktok\.com|producthunt\.com|itch\.io|store\.steampowered\.com|chromewebstore\.google\.com|marketplace\.visualstudio\.com)$/i;

/** The product's own site: a GitHub repository's homepage when it has one; null (with a reason) for platform pages. */
export async function ownSiteUrl(raw: string): Promise<{ url: string | null; why?: string }> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { url: null, why: "The product's website address is not a valid URL." };
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "github.com") {
    const [owner, repo] = u.pathname.split("/").filter(Boolean);
    if (!owner || !repo) return { url: null, why: "The website is a GitHub page, not the product's own site." };
    try {
      const r = await safeFetch(`https://api.github.com/repos/${owner}/${repo.replace(/\.git$/, "")}`, { accept: "application/json" });
      const home = (JSON.parse(r.text) as { homepage?: string | null }).homepage?.trim();
      if (home && /^https?:\/\//.test(home) && !/github\.(com|io)/.test(new URL(home).hostname)) return { url: home };
    } catch {
      // fall through
    }
    return { url: null, why: "The website is a GitHub repository without its own homepage, so there is no brand to read. Add the product's own website, or set the colours by hand." };
  }
  if (host.endsWith("github.io")) return { url: u.toString() };
  if (PLATFORM_HOSTS.test(host)) return { url: null, why: `The website is a page on ${host}, not the product's own site, so its colours would be ${host}'s.` };
  return { url: u.toString() };
}

/* ------------------------------------------------------------------ */
/* Files: images to PNG, Google Fonts to TTF                             */
/* ------------------------------------------------------------------ */

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/jpg", "image/svg+xml", "image/webp", "image/gif", "image/avif"];
const FONT_FILE_RE = /^[a-f0-9]{64}\.ttf$/;

export function fontsDir(organizationId: number): string {
  return path.join(orgDir(organizationId), "fonts");
}
/** Absolute path of a stored font; throws for anything that is not <sha256>.ttf. */
export function fontFilePath(organizationId: number, file: string): string {
  if (!FONT_FILE_RE.test(file)) throw new Error("Invalid font file name");
  return path.join(fontsDir(organizationId), file);
}

export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: dv.getUint32(16), height: dv.getUint32(20) };
}

function svgAspect(svg: string): number {
  const vb = svg.match(/viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  if (vb && Number(vb[1]) > 0 && Number(vb[2]) > 0) return Number(vb[1]) / Number(vb[2]);
  const w = Number(svg.match(/<svg[^>]*\swidth\s*=\s*["']?([\d.]+)/i)?.[1]);
  const h = Number(svg.match(/<svg[^>]*\sheight\s*=\s*["']?([\d.]+)/i)?.[1]);
  return w > 0 && h > 0 ? w / h : 1;
}

/** Draws an SVG to PNG with the image renderer (scripts and links in the SVG are never run). */
async function svgToPng(svg: string, box: number): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const { ImageResponse } = await import("next/og");
  const aspect = Math.min(6, Math.max(1 / 6, svgAspect(svg)));
  const width = Math.round(aspect >= 1 ? box : box * aspect);
  const height = Math.round(aspect >= 1 ? box / aspect : box);
  const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  const React = await import("react");
  const el = React.createElement("div", { style: { display: "flex", width: "100%", height: "100%" } }, React.createElement("img", { src, width, height }));
  const res = new ImageResponse(el, { width, height });
  return { bytes: new Uint8Array(await res.arrayBuffer()), width, height };
}

/** Converts a raster image to PNG no wider than `maxW` (ffmpeg); PNGs within size pass through. */
async function rasterToPng(organizationId: number, bytes: Uint8Array, type: string, maxW: number): Promise<{ bytes: Uint8Array; width: number; height: number } | null> {
  const size = type === "image/png" ? pngSize(bytes) : null;
  if (size && size.width <= maxW) return { bytes, ...size };
  if (!(await ffmpegAvailable())) return size ? { bytes, ...size } : null;
  const dir = path.join(orgDir(organizationId), `tmp-${randomBytes(8).toString("hex")}`);
  await fs.mkdir(dir, { recursive: true });
  try {
    const input = path.join(dir, "in");
    const out = path.join(dir, "out.png");
    await fs.writeFile(input, bytes);
    const r = await runProcess(ffmpegBinary(), ["-y", "-hide_banner", "-loglevel", "error", "-nostdin", "-i", input, "-frames:v", "1", "-vf", `scale='min(${maxW},iw)':-2`, out], 30_000);
    if (r.code !== 0) return null;
    const png = new Uint8Array(await fs.readFile(out));
    const s = pngSize(png);
    return s ? { bytes: png, ...s } : null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Fetches an image (or decodes an inline data: SVG) and returns it as PNG. */
export async function imageAsPng(organizationId: number, src: string, opts: { maxBytes: number; maxW: number }): Promise<{ png: { bytes: Uint8Array; width: number; height: number }; svgText?: string } | null> {
  if (src.startsWith("data:")) {
    const m = src.match(/^data:image\/svg\+xml(;base64)?,([\s\S]*)$/i);
    if (!m) return null;
    const svg = m[1] ? Buffer.from(m[2]!, "base64").toString("utf8") : decodeURIComponent(m[2]!);
    if (svg.length > 200_000) return null;
    return { png: await svgToPng(svg, opts.maxW), svgText: svg };
  }
  const r = await safeFetchBytes(src, { types: IMAGE_TYPES, maxBytes: opts.maxBytes, accept: "image/*" });
  if (r.contentType === "image/svg+xml") {
    const svg = new TextDecoder().decode(r.bytes);
    return { png: await svgToPng(svg, opts.maxW), svgText: svg };
  }
  const png = await rasterToPng(organizationId, r.bytes, r.contentType, opts.maxW);
  return png ? { png } : null;
}

/** Downloads one Google Fonts family at the nearest available weight as TTF into the organisation's fonts folder. */
export async function fetchGoogleFont(organizationId: number, family: string, weight: number): Promise<BrandFont | null> {
  const res = await safeFetchBytes(`https://fonts.googleapis.com/css2?family=${encodeURIComponent(family).replace(/%20/g, "+")}:wght@${[400, 500, 600, 700, 800, 900].join(";")}`, { types: ["text/css"], maxBytes: 200_000, accept: "text/css,*/*" }).catch(() => null);
  if (!res) return null; // not a Google Fonts family (or a variable-only one)
  const text = new TextDecoder().decode(res.bytes);
  const faces = [...text.matchAll(/@font-face\s*\{([^}]*)\}/g)]
    .map((m) => ({ w: Number(m[1]!.match(/font-weight:\s*(\d+)/)?.[1] ?? 400), style: m[1]!.match(/font-style:\s*(\w+)/)?.[1] ?? "normal", url: m[1]!.match(/url\((https:\/\/fonts\.gstatic\.com\/[^)]+\.ttf)\)/)?.[1] }))
    .filter((f) => f.url && f.style === "normal");
  const face = faces.sort((a, b) => Math.abs(a.w - weight) - Math.abs(b.w - weight))[0];
  if (!face) return null;
  const r = await safeFetchBytes(face.url!, { types: ["font/ttf", "font/sfnt", "application/x-font-ttf", "application/octet-stream"], maxBytes: 2 * 1024 * 1024 }).catch(() => null);
  if (!r || r.bytes.length < 1000) return null;
  const file = `${sha256Of(r.bytes)}.ttf`;
  await fs.mkdir(fontsDir(organizationId), { recursive: true });
  await fs.writeFile(fontFilePath(organizationId, file), r.bytes);
  return { family, weight: face.w, file };
}

/* ------------------------------------------------------------------ */
/* Import                                                               */
/* ------------------------------------------------------------------ */

export type ImportResult = { ok: boolean; product: Product; found: string[]; note: string };

const fresh = (b: Brand) => {
  if (!b.importedAt) return false;
  const age = Date.now() - Date.parse(b.importedAt);
  return age < (b.importNote ? 3 : 30) * 86_400_000;
};

/**
 * Reads the product's website and stores its brand. `force` (the Import button) replaces colours a person set by
 * hand; automatic imports keep them and only add what is missing (logo, image, fonts).
 */
export async function importSiteBrand(db: Db, product: Product, opts: { force?: boolean } = {}): Promise<ImportResult> {
  const now = new Date().toISOString();
  const save = async (brand: Brand) => {
    const [row] = await db.update(products).set({ brand }).where(and(eq(products.id, product.id), eq(products.organizationId, product.organizationId))).returning();
    return row ?? { ...product, brand };
  };
  const fail = async (note: string): Promise<ImportResult> => ({ ok: false, product: await save({ ...product.brand, importedAt: now, importNote: note }), found: [], note });
  if (!product.url) return fail("The product has no website address.");
  const site = await ownSiteUrl(product.url);
  if (!site.url) return fail(site.why!);

  let page;
  try {
    page = await safeFetch(site.url);
  } catch (e) {
    return fail(`The website could not be read: ${(e as Error).message}`);
  }
  if (page.status >= 400 || page.contentType !== "text/html") return fail(`The website answered HTTP ${page.status} (${page.contentType}).`);
  const info = parsePage(page.text, page.url);

  let css = info.inlineCss;
  for (const href of info.stylesheets.filter((u) => !u.includes("fonts.googleapis.com")).slice(0, 4)) {
    try {
      const r = await safeFetchBytes(href, { types: ["text/css"], maxBytes: 1_500_000, accept: "text/css" });
      css += `\n${new TextDecoder().decode(r.bytes)}`;
    } catch {
      // a stylesheet that cannot be read is skipped
    }
  }

  const found: string[] = [];
  const orgId = product.organizationId;
  const b: Brand = { ...product.brand };
  let logoSvg: string | undefined;

  if (info.logo) {
    try {
      const img = await imageAsPng(orgId, info.logo, { maxBytes: 2 * 1024 * 1024, maxW: 512 });
      if (img) {
        logoSvg = img.svgText;
        const { asset } = await saveAsset(db, { organizationId: orgId, productId: product.id, kind: "logo", title: `${product.name} logo (from website)`, ext: "png", bytes: img.png.bytes, width: img.png.width, height: img.png.height, license: "owned", spec: { source: info.logo.startsWith("data:") ? page.url : info.logo, generator: "site-brand" } });
        b.logoAssetId = asset.id;
        found.push("logo");
      }
    } catch {
      // no logo
    }
  }
  if (info.hero) {
    try {
      const img = await imageAsPng(orgId, info.hero, { maxBytes: 6 * 1024 * 1024, maxW: 1600 });
      if (img && img.png.width >= 400) {
        const { asset } = await saveAsset(db, { organizationId: orgId, productId: product.id, kind: "brand_image", title: `${product.name} website image`, ext: "png", bytes: img.png.bytes, width: img.png.width, height: img.png.height, license: "owned", spec: { source: info.hero, generator: "site-brand" } });
        b.heroAssetId = asset.id;
        found.push("website image");
      }
    } catch {
      // no hero
    }
  }

  const colors = pickColors({ css, html: page.text.slice(0, 400_000), themeColor: info.themeColor, logoSvg });
  const fonts = pickFonts(css, info.fontFamilies);
  if (opts.force || !b.manual) {
    if (colors.primary) {
      b.primary = colors.primary;
      found.push("brand colour");
    }
    if (colors.background) b.background = colors.background;
    const bg = isHexColor(b.background) ? b.background : "#f8fafc";
    // Accent is drawn as text on the background: keep it only when it reads well.
    const accent = colors.accent && contrast(colors.accent, bg) >= 4.5 ? colors.accent : b.primary && contrast(b.primary, bg) >= 4.5 ? b.primary : undefined;
    if (accent) b.accent = accent;
    else delete b.accent;
    b.font = fonts.generic;
    if (opts.force) b.manual = false;
  }
  const heading = fonts.heading ? await fetchGoogleFont(orgId, fonts.heading, 800).catch(() => null) : null;
  const body = fonts.body ? await fetchGoogleFont(orgId, fonts.body, 500).catch(() => null) : null;
  if (heading || body) {
    b.fonts = { heading: heading ?? body ?? undefined, body: body ?? heading ?? undefined };
    found.push(`fonts (${[...new Set([heading?.family, body?.family].filter(Boolean))].join(", ")})`);
  }

  b.source = page.url;
  b.siteName = info.siteName;
  b.importedAt = now;
  if (found.length) delete b.importNote;
  else b.importNote = "The website was read, but no colours, logo, image or fonts were found.";
  const updated = await save(b);
  return { ok: found.length > 0, product: updated, found, note: found.length ? `Found ${found.join(", ")} on ${new URL(page.url).host}.` : b.importNote! };
}

const inflight = new Map<number, Promise<Product>>();

/** Imports the brand once (and refreshes it monthly) for products with a website; never throws. */
export async function ensureSiteBrand(db: Db, product: Product): Promise<Product> {
  if (!product.url || process.env.AURA_BRAND_IMPORT === "off" || fresh(product.brand)) return product;
  const running = inflight.get(product.id);
  if (running) return running;
  const job = (async () => {
    const [cur] = await db.select().from(products).where(and(eq(products.id, product.id), eq(products.organizationId, product.organizationId)));
    if (!cur) return product;
    if (fresh(cur.brand)) return cur;
    return (await importSiteBrand(db, cur)).product;
  })()
    .catch(() => product)
    .finally(() => inflight.delete(product.id));
  inflight.set(product.id, job);
  return job;
}
