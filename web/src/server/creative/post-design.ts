import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { assets, type Asset, type Organization, type Product } from "@/db/schema";
import { runAI } from "../ai/gateway";
import { productBrief, verifiedFactText } from "../agents/framework";
import { aiBackdrop, imageGenKeysOf, pexelsKeyOf, photoBackdrop, pixabayKeyOf } from "./backdrop";
import { lookAtPictures } from "../media/look";
import { resolveBrand } from "./brand";
import { BriefSchema, DESIGN_SYSTEM, NEEDS_IMAGE, TAKES_IMAGE, designPrompt, fallbackBrief, settleBrief, withoutImage, type DesignBrief, type Layout } from "./design";
import type { BrandKit } from "./kit";
import { POSTER, renderPoster, type Backdrop } from "./poster";
import { saveAsset, specHash } from "./storage";

/** Fresh designs per product per day; after that, posts reuse the least-used recent pictures. */
export const DESIGNS_PER_DAY = 12;

export type DesignOutcome = { ok: true; asset: Asset; usedAi: boolean; note: string } | { ok: false; note: string };

/** The post's words without media markers and links (what the picture should be about). */
export const postIdea = (text: string) => text.replace(/\[\[[^\]]*\]\]/g, " ").replace(/https?:\/\/\S+/g, " ").replace(/\s+/g, " ").trim();

/** Asks the AI picture check whether a photo fits the post; true when the check cannot run (as before it existed). */
async function photoFits(db: Db, organizationId: number, productId: number, bytes: Uint8Array, say: string, query: string, story: string): Promise<boolean> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aura-look-"));
  try {
    const file = path.join(dir, "photo");
    await fs.writeFile(file, bytes);
    const r = await lookAtPictures(db, { organizationId, productId, agent: "creative", story }, [{ file, kind: "image", say, query }]);
    return !r.rejected.has(0);
  } catch {
    return true;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Designs a new picture for one post: an AI art director writes the brief from the post and verified facts, a
 * background is found or made, and the poster is drawn in the product's brand. Returns ok:false (with why) when the
 * daily allowance is used up or drawing fails; the caller then reuses an existing picture.
 */
export async function designPostImage(db: Db, org: Organization, product: Product, kit: BrandKit, sig: string, text: string, opts: { now?: Date; random?: () => number } = {}): Promise<DesignOutcome> {
  const now = opts.now ?? new Date();
  const random = opts.random ?? Math.random;
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(assets)
    .where(and(eq(assets.organizationId, org.id), eq(assets.productId, product.id), eq(assets.kind, "social_image"), gte(assets.createdAt, new Date(now.getTime() - 24 * 3600_000))));
  if (n >= DESIGNS_PER_DAY) return { ok: false, note: `already designed ${n} pictures today` };

  const recent = await db
    .select({ spec: assets.spec })
    .from(assets)
    .where(and(eq(assets.organizationId, org.id), eq(assets.productId, product.id), eq(assets.kind, "social_image")))
    .orderBy(desc(assets.createdAt))
    .limit(2);
  const avoid = recent.map((r) => (r.spec as { brief?: { layout?: Layout } }).brief?.layout).filter((l): l is Layout => !!l);

  const idea = postIdea(text);
  const facts = await verifiedFactText(db, org.id, product);
  const source = `${idea}\n${facts}\n${product.name}`;
  const fallbackHeadline = product.tagline || product.name;
  let brief: DesignBrief;
  let usedAi = false;
  const out = idea
    ? await runAI(db, {
        organizationId: org.id,
        productId: product.id,
        agent: "creative",
        purpose: "creative.design",
        system: DESIGN_SYSTEM,
        prompt: designPrompt({ brief: await productBrief(db, org.id, product), post: idea, avoid, hasPoints: true }),
        schema: BriefSchema,
        maxTokens: 500,
        temperature: 0.8,
      })
    : null;
  if (out?.ok) {
    brief = settleBrief(out.data, { source, fallbackHeadline, avoid, random });
    usedAi = true;
  } else brief = fallbackBrief(product, avoid, random);

  // A background: AI-made, else a photo, else the product's own website image.
  let backdrop: Backdrop | null = null;
  let from = "none";
  if (TAKES_IMAGE.includes(brief.layout)) {
    const settings = org.newsShorts ?? {};
    const gen = imageGenKeysOf(settings);
    if (gen && brief.art) {
      backdrop = await aiBackdrop(gen, brief.art, { seed: Math.floor(random() * 1e9) });
      if (backdrop) from = "ai";
    }
    if (!backdrop && brief.scene) {
      backdrop = await photoBackdrop(brief.scene, {
        pexels: pexelsKeyOf(settings),
        pixabay: pixabayKeyOf(settings),
        // Each photo is looked at next to the hook first; one that does not fit the post is skipped.
        accept: (bytes) => photoFits(db, org.id, product.id, bytes, `${brief.headline}. ${brief.sub}`, brief.scene, idea),
        tries: 4,
      });
      if (backdrop) from = "photo";
    }
    if (!backdrop && kit.hero) {
      backdrop = { src: kit.hero.src };
      from = "site";
    }
  }

  // No picture for a layout that needs one: another layout that looks finished without it.
  if (!backdrop && NEEDS_IMAGE.includes(brief.layout)) brief = { ...brief, layout: withoutImage(brief.layout, avoid, random) };

  let bytes: Uint8Array;
  try {
    bytes = await renderPoster({ brief, brand: resolveBrand(product.brand), kit, productName: product.name, backdrop });
  } catch (e) {
    return { ok: false, note: `the picture could not be drawn (${e instanceof Error ? e.message : "error"})` };
  }
  const layout = brief.layout;
  const { asset } = await saveAsset(db, {
    organizationId: org.id,
    productId: product.id,
    kind: "social_image",
    title: `Post picture · ${brief.headline}`,
    ext: "png",
    bytes,
    width: POSTER.width,
    height: POSTER.height,
    spec: {
      template: "poster",
      generator: "poster",
      brief: { ...brief, layout },
      backdrop: { from, ...(backdrop?.credit ? { credit: backdrop.credit } : {}), ...(backdrop?.ai ? { ai: true } : {}) },
      aiGenerated: from === "ai",
      brandSig: sig,
      specHash: specHash({ v: 1, brief, from, at: now.toISOString(), sig }),
    },
  });
  const what = from === "ai" ? "an AI-made background" : from === "photo" ? "a photo" : from === "site" ? "the website image" : "brand shapes";
  return { ok: true, asset, usedAi, note: `designed a ${layout} picture with ${what}${usedAi ? "" : " (AI unavailable: product tagline)"}` };
}
