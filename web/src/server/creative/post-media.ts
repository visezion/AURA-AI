import { and, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import { assets, posts, type Asset, type Organization, type Product } from "@/db/schema";
import { authorize } from "../autonomy/authorize";
import { recordDecision } from "../autonomy/decisions";
import { parsePostMedia, postMediaMarker } from "../connectors/media";
import { brandSignature, generateImage } from "./index";
import { loadBrandKit } from "./kit";
import { ensureSiteBrand } from "./site-brand";
import { designPostImage } from "./post-design";

/**
 * Channels whose posts get a picture automatically. Threads and Google Business Profile fetch it by URL and fall back
 * to text without a public address; Instagram gets videos (pictures only with a public address, see the cadence).
 */
export const VISUAL_CHANNELS: readonly string[] = ["mastodon", "bluesky", "linkedin", "facebook", "pinterest", "threads", "telegram", "google_business"];

const IMAGE_MIME = new Set(["image/png", "image/jpeg"]);
const KIND_RANK: Record<string, number> = { social_image: 0, og_image: 1, brand_image: 2, infographic: 3, diagram: 4, screenshot: 5, banner: 6 };

/** A feed-friendly shape: roughly square up to the 1.91:1 link-card ratio. Story and banner crops are left out. */
const feedShaped = (a: Pick<Asset, "width" | "height">) => !a.width || !a.height || (a.width / a.height >= 0.9 && a.width / a.height <= 2.0);

export type PickedMedia = { assetId: number; title: string; generated: boolean };

/**
 * The picture for one post. With the post's text (and when the asset_generation policy allows it), an AI art
 * director designs a new picture for that post: a short hook from the post over a photo or AI-made background in
 * the product's brand (see post-design.ts), up to a daily allowance. Otherwise it chooses a ready image of the product
 * that was used least (and longest ago) in recent posts; with none, it renders a branded headline image from the
 * product's own name and tagline. Returns null (with a reason) when nothing suitable can be attached.
 */
export async function pickPostImage(
  db: Db,
  org: Organization,
  productIn: Product,
  opts: { text?: string } = {},
): Promise<{ media: PickedMedia | null; note: string }> {
  const product = await ensureSiteBrand(db, productIn);
  const kit = await loadBrandKit(db, product);
  const sig = brandSignature(product, kit.signature);
  let designNote = "";
  if (opts.text?.trim()) {
    const auth = await authorize(db, org, "asset_generation");
    if (auth.decision === "allow") {
      const d = await designPostImage(db, org, product, kit, sig, opts.text).catch((e: unknown) => ({ ok: false as const, note: e instanceof Error ? e.message : "error" }));
      if (d.ok) {
        await recordDecision(db, {
          organizationId: org.id,
          productId: product.id,
          actor: "creative",
          category: "asset_generation",
          action: "assets.post_design",
          rationale: `Designed a picture for this post: ${d.note}.`,
          inputs: { assetId: d.asset.id },
          policyDecision: "allow",
          outcome: "done",
        });
        return { media: { assetId: d.asset.id, title: d.asset.title, generated: true }, note: d.note };
      }
      designNote = ` (no new design: ${d.note})`;
    }
  }
  // Images drawn before the brand changed (or before it was read from the website) are not reused.
  const current = (a: Asset) => {
    const sp = a.spec as { generator?: string; brandSig?: string };
    return (sp.generator !== "og-template" && sp.generator !== "poster") || sp.brandSig === sig;
  };
  const rows = await db
    .select()
    .from(assets)
    .where(and(eq(assets.organizationId, org.id), eq(assets.productId, product.id), eq(assets.status, "ready"), inArray(assets.kind, ["social_image", "og_image", "brand_image", "infographic", "diagram", "screenshot", "banner"])))
    .orderBy(desc(assets.createdAt))
    .limit(60);
  const candidates = rows.filter((a) => IMAGE_MIME.has(a.mime) && feedShaped(a) && current(a));

  if (candidates.length) {
    const recent = await db
      .select({ body: posts.body })
      .from(posts)
      .where(and(eq(posts.organizationId, org.id), eq(posts.productId, product.id)))
      .orderBy(desc(posts.createdAt))
      .limit(100);
    const uses = new Map<number, { n: number; last: number }>();
    recent.forEach((r, i) => {
      const id = parsePostMedia(r.body).assetId;
      if (!id) return;
      const u = uses.get(id) ?? { n: 0, last: i };
      u.n++;
      u.last = Math.min(u.last, i); // smaller index = more recent
      uses.set(id, u);
    });
    const best = [...candidates].sort((a, b) => {
      const ua = uses.get(a.id);
      const ub = uses.get(b.id);
      return (ua?.n ?? 0) - (ub?.n ?? 0) || (ub?.last ?? 1e9) - (ua?.last ?? 1e9) || (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9) || b.id - a.id;
    })[0]!;
    return { media: { assetId: best.id, title: best.title, generated: false }, note: `reused a ready Creative Studio image${designNote}` };
  }

  const auth = await authorize(db, org, "asset_generation");
  if (auth.decision !== "allow") return { media: null, note: `no image attached: asset generation is not allowed right now (${auth.decision})` };
  const tagline = product.tagline || product.description.split(/(?<=[.!?])\s/)[0] || product.name;
  const made = await generateImage(db, org.id, product, { template: "headline", aspect: "og", title: product.name, subtitle: tagline });
  if (!made.ok) return { media: null, note: `no image attached: ${made.error}` };
  await recordDecision(db, {
    organizationId: org.id,
    productId: product.id,
    actor: "content",
    category: "asset_generation",
    action: "assets.post_image",
    rationale: "No ready image existed for this product, so a branded headline image was rendered from its own name and tagline.",
    inputs: { assetId: made.asset.id },
    policyDecision: "allow",
    outcome: "done",
  });
  return { media: { assetId: made.asset.id, title: made.asset.title, generated: true }, note: "rendered a branded headline image" };
}

/** Appends the image marker to a post body. */
export const bodyWithImage = (body: string, assetId: number) => `${body.trimEnd()}\n\n${postMediaMarker("image", assetId)}`;
