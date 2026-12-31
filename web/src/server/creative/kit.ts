import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import { assets, type Product } from "@/db/schema";
import { assetFilePath } from "./storage";
import { fontFilePath } from "./site-brand";

export type KitFont = { name: string; data: ArrayBuffer; weight: 400 | 500 | 600 | 700 | 800 | 900; style: "normal" };

/** What the image and video renderer draws besides colours: the product's logo, its site image and its typefaces. */
export type BrandKit = {
  logo?: { src: string; width: number; height: number };
  hero?: { src: string; width: number; height: number };
  fonts: KitFont[];
  heading?: string;
  body?: string;
  host?: string;
  /** Changes whenever the logo, image or fonts change, so cached assets are regenerated. */
  signature: string;
};

export const EMPTY_KIT: BrandKit = { fonts: [], signature: "none" };

const cache = new Map<string, BrandKit>();

export function hostOf(url: string): string | undefined {
  try {
    return url ? new URL(url).host.replace(/^www\./, "") : undefined;
  } catch {
    return undefined;
  }
}

const toWeight = (w: number): KitFont["weight"] => ([400, 500, 600, 700, 800, 900] as const).reduce((a, b) => (Math.abs(b - w) < Math.abs(a - w) ? b : a), 400 as KitFont["weight"]);

/** Loads the product's brand kit from storage (cached per process). Missing files are simply left out. */
export async function loadBrandKit(db: Db, product: Product): Promise<BrandKit> {
  const b = product.brand ?? {};
  const host = hostOf(product.url);
  const ids = [b.logoAssetId, b.heroAssetId].filter((x): x is number => Number.isSafeInteger(x));
  const fonts = [b.fonts?.heading, b.fonts?.body].filter((f): f is NonNullable<typeof f> => !!f);
  const key = `${product.organizationId}:${ids.join(",")}:${fonts.map((f) => f.file).join(",")}:${host ?? ""}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const kit: BrandKit = { fonts: [], host, signature: "none" };
  const parts: string[] = [];
  if (ids.length) {
    const rows = await db.select().from(assets).where(and(eq(assets.organizationId, product.organizationId), inArray(assets.id, ids), eq(assets.status, "ready")));
    for (const r of rows) {
      if (r.mime !== "image/png") continue;
      try {
        const bytes = await fs.readFile(assetFilePath(r.organizationId, r.path));
        const img = { src: `data:image/png;base64,${bytes.toString("base64")}`, width: r.width ?? 512, height: r.height ?? 512 };
        if (r.id === b.logoAssetId) kit.logo = img;
        if (r.id === b.heroAssetId) kit.hero = img;
        parts.push(r.sha256.slice(0, 12));
      } catch {
        // file gone: draw without it
      }
    }
  }
  const seen = new Set<string>();
  for (const f of fonts) {
    if (seen.has(f.file)) continue;
    seen.add(f.file);
    try {
      const buf = await fs.readFile(fontFilePath(product.organizationId, f.file));
      kit.fonts.push({ name: f.family, data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer, weight: toWeight(f.weight), style: "normal" });
      parts.push(f.file.slice(0, 12));
    } catch {
      // font gone
    }
  }
  if (kit.fonts.length) {
    kit.heading = b.fonts?.heading && kit.fonts.some((f) => f.name === b.fonts!.heading!.family) ? b.fonts.heading.family : kit.fonts[0]!.name;
    kit.body = b.fonts?.body && kit.fonts.some((f) => f.name === b.fonts!.body!.family) ? b.fonts.body.family : kit.heading;
  }
  kit.signature = parts.length ? parts.join("-") : "none";
  if (cache.size > 40) cache.delete(cache.keys().next().value!);
  cache.set(key, kit);
  return kit;
}

/** Font-family value for the renderer: the brand face first, the bundled face as fallback. */
export const family = (name: string | undefined) => (name ? `"${name}", geist` : undefined);
/** Style fragment that sets the brand face only when there is one (an explicit undefined breaks the renderer). */
export const ffam = (name: string | undefined): { fontFamily?: string } => (name ? { fontFamily: `"${name}", geist` } : {});

let fallback: Promise<KitFont | null> | null = null;
/** next/og's bundled face: passing brand fonts replaces it, so it is added back for glyphs the brand face lacks. */
export function bundledFont(): Promise<KitFont | null> {
  fallback ??= fs
    .readFile(`${process.cwd()}/node_modules/next/dist/compiled/@vercel/og/Geist-Regular.ttf`)
    .then((buf) => ({ name: "geist", data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer, weight: 400 as const, style: "normal" as const }))
    .catch(() => null);
  return fallback;
}

/** Fonts option for ImageResponse: undefined (renderer default) without brand fonts. */
export async function renderFonts(kit: BrandKit | undefined): Promise<KitFont[] | undefined> {
  if (!kit?.fonts.length) return undefined;
  const g = await bundledFont();
  return g ? [...kit.fonts, g] : kit.fonts;
}

let bold: Promise<KitFont | null> | null = null;
/** Montserrat ExtraBold (SIL Open Font Licence, bundled), the heavy face social captions and posters use. */
export function boldFont(): Promise<KitFont | null> {
  bold ??= fs
    .readFile(path.join(process.cwd(), "src/server/media/fonts/Montserrat-ExtraBold.ttf"))
    .then((buf) => ({ name: "Montserrat", data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer, weight: 800 as const, style: "normal" as const }))
    .catch(() => null);
  return bold;
}
