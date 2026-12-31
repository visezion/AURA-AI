import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { keywords, type Asset, type AssetKind, type Product } from "@/db/schema";
import { loadOrgProduct, withRun } from "../agents/framework";
import { authorize } from "../autonomy/authorize";
import { recordDecision } from "../autonomy/decisions";
import type { IntelInput, IntelResult } from "../intel/tasks";
import { resolveBrand } from "./brand";
import { translateSlides, verifiedFeatureTitles, writeAdScript, type AdScene } from "./copy";
import { renderSceneFrame } from "./ad";
import { loadBrandKit } from "./kit";
import { ensureSiteBrand } from "./site-brand";
import { ASPECTS, renderOgPng, validateOgSpec, type AspectKey, type OgSpec } from "./og";
import { assetWithSpecHash, saveAsset, specHash } from "./storage";
import { barChartSvg, flowSvg, funnelSvg } from "./svg";
import { adSoundtrack } from "./ad-sound";
import { checkVideo } from "../media/qa";
import { VIDEO_ASPECT, ffmpegAvailable, renderTimeline, toSrt, toVtt, type VideoFormat } from "./video";

export { renderOgImage, type OgSpec } from "./og";

const SPEC_VERSION = 3; // 2: drawn with the brand kit (logo, fonts, site address); 3: narrated, with music
const encoder = new TextEncoder();

export type GenResult = { ok: true; asset: Asset; skipped: boolean } | { ok: false; error: string };

const kindFor = (spec: OgSpec): AssetKind => (spec.template === "headline" ? (spec.aspect === "og" ? "og_image" : "banner") : spec.template === "steps" ? "diagram" : "infographic");

/** Renders one image template to PNG and stores it. Skips (returns the existing asset) when the same spec was already generated. */
export async function generateImage(db: Db, organizationId: number, productIn: Product, input: Omit<OgSpec, "productName" | "brand">): Promise<GenResult> {
  const product = await ensureSiteBrand(db, productIn);
  const spec: OgSpec = { ...input, productName: product.name, brand: product.brand };
  try {
    validateOgSpec(spec);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  const kit = await loadBrandKit(db, product);
  const hash = specHash({ v: SPEC_VERSION, ...input, productName: product.name, brand: resolveBrand(product.brand), kit: kit.signature, host: kit.host });
  const existing = await assetWithSpecHash(db, organizationId, product.id, hash);
  if (existing) return { ok: true, asset: existing, skipped: true };
  const { bytes, width, height } = await renderOgPng(spec, kit);
  const { asset } = await saveAsset(db, {
    organizationId,
    productId: product.id,
    kind: kindFor(spec),
    title: `${spec.title ?? spec.stat?.label ?? spec.template} (${spec.aspect})`,
    ext: "png",
    bytes,
    width,
    height,
    spec: { ...input, specHash: hash, generator: "og-template", brandSig: brandSignature(product, kit.signature) },
  });
  return { ok: true, asset, skipped: false };
}

async function saveSvg(db: Db, organizationId: number, product: Product, kind: AssetKind, title: string, svg: string, spec: Record<string, unknown>): Promise<GenResult> {
  const hash = specHash({ v: SPEC_VERSION, ...spec, brand: resolveBrand(product.brand) });
  const existing = await assetWithSpecHash(db, organizationId, product.id, hash);
  if (existing) return { ok: true, asset: existing, skipped: true };
  const m = /width="(\d+)" height="(\d+)"/.exec(svg);
  const { asset } = await saveAsset(db, {
    organizationId,
    productId: product.id,
    kind,
    title,
    ext: "svg",
    bytes: encoder.encode(svg),
    width: m ? Number(m[1]) : null,
    height: m ? Number(m[2]) : null,
    spec: { ...spec, specHash: hash, generator: "svg" },
  });
  return { ok: true, asset, skipped: false };
}

/** Bar chart of observed demand signals per keyword (labelled as observed signals, not search volume). */
export async function generateDemandChart(db: Db, organizationId: number, product: Product): Promise<GenResult> {
  const rows = await db
    .select({ keyword: keywords.keyword, signals: keywords.signals })
    .from(keywords)
    .where(and(eq(keywords.organizationId, organizationId), eq(keywords.productId, product.id)))
    .orderBy(desc(keywords.score))
    .limit(40);
  const data = rows
    .map((r) => ({ label: r.keyword, value: Object.values(r.signals ?? {}).reduce((a, n) => a + (Number.isFinite(n) && n > 0 ? n : 0), 0) }))
    .filter((r) => r.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, 8);
  if (!data.length) return { ok: false, error: "No keywords with observed signals yet." };
  const svg = barChartSvg(data, resolveBrand(product.brand), { title: "Observed demand signals", productName: product.name });
  return saveSvg(db, organizationId, product, "infographic", "Observed demand signals by keyword", svg, { template: "demand-bars", data });
}

export async function generateFunnel(db: Db, organizationId: number, product: Product, stages: { label: string; count: number }[], source: string): Promise<GenResult> {
  try {
    const svg = funnelSvg(stages, resolveBrand(product.brand), { title: "Journey funnel", productName: product.name, source });
    return saveSvg(db, organizationId, product, "infographic", "Journey funnel", svg, { template: "funnel", stages, source });
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export async function generateFlow(db: Db, organizationId: number, product: Product, steps: string[]): Promise<GenResult> {
  try {
    const svg = flowSvg(steps, resolveBrand(product.brand), { title: "How it works", productName: product.name });
    return saveSvg(db, organizationId, product, "diagram", "How it works", svg, { template: "flow", steps });
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export type VideoOutcome =
  | { ok: true; video: Asset; subtitles: Asset[]; skipped: boolean; notes: string[]; usedAi: boolean; costMicros: number }
  | { ok: false; error: string; costMicros: number };

/** Identifies the brand an asset was drawn with, so stale (pre-import) images are not reused for posts. */
export const brandSignature = (product: Product, kitSig: string) => `${JSON.stringify(resolveBrand(product.brand))}|${kitSig}`;

/**
 * One narrated ad video with music and sidecar subtitles (WebVTT + SRT): an AI-written script for this product's audience (hook,
 * problem, solution, features, call to action), each scene drawn in the product's colours, logo, typefaces and site
 * image, with text that builds in and varied scene transitions. Facts come from verified knowledge only.
 */
export async function generateVideo(
  db: Db,
  organizationId: number,
  productIn: Product,
  opts: { format?: VideoFormat; language?: string; angle?: string; angleReason?: string } = {},
): Promise<VideoOutcome> {
  const format = opts.format ?? "16:9";
  if (!VIDEO_ASPECT[format]) return { ok: false, error: "Unknown video format", costMicros: 0 };
  if (!(await ffmpegAvailable())) return { ok: false, error: "FFmpeg not available on this server, so no video was created.", costMicros: 0 };
  const product = await ensureSiteBrand(db, productIn);
  const kit = await loadBrandKit(db, product);
  const notes: string[] = [];
  let costMicros = 0;
  const features = await verifiedFeatureTitles(db, organizationId, product, 2);
  const written = await writeAdScript(db, { organizationId, product, features, angle: opts.angle });
  costMicros += written.costMicros;
  if (written.note) notes.push(written.note);
  let scenes: AdScene[] = written.scenes;
  let language = "en";
  if (opts.language && opts.language !== "en") {
    const t = await translateSlides(db, { organizationId, productId: product.id, slides: scenes.map(({ headline, caption }) => ({ headline, caption })), language: opts.language });
    costMicros += t.costMicros;
    if (t.slides) {
      scenes = scenes.map((s, i) => ({ ...s, ...t.slides![i]! }));
      language = opts.language;
    } else notes.push(`${t.note ?? "Translation unavailable"}; the video is in English.`);
  }
  const hash = specHash({ v: SPEC_VERSION, kind: "video", format, language, scenes, productName: product.name, brand: resolveBrand(product.brand), kit: kit.signature, host: kit.host });
  const existing = await assetWithSpecHash(db, organizationId, product.id, hash);
  if (existing) return { ok: true, video: existing, subtitles: [], skipped: true, notes, usedAi: written.usedAi, costMicros };

  const aspect: AspectKey = VIDEO_ASPECT[format];
  const frames: Uint8Array[] = [];
  for (const [index, scene] of scenes.entries()) {
    for (const step of ["a", "b"] as const) {
      frames.push(await renderSceneFrame({ scene, step, index, total: scenes.length, aspect, productName: product.name, brand: product.brand, kit }));
    }
  }
  // A narrator tells the scenes as one story over music (English); other languages get music and subtitles.
  const sound = await adSoundtrack(language === "en" ? scenes : scenes.map((s) => ({ ...s, say: undefined })), { language, key: `${product.name}|${written.angle}|${hash}` });
  if (sound.note) notes.push(sound.note);
  const plan = sound.plan;
  const size = ASPECTS[aspect];
  const rendered = await renderTimeline(organizationId, frames, plan, 300_000, sound.wav, size, async (file) => (await checkVideo(file, { width: size.width, height: size.height, durationS: plan.totalS, sound: true })).problems);
  if (!rendered.ok) return { ok: false, error: rendered.error, costMicros };
  const { width, height } = ASPECTS[aspect];
  const { asset: video } = await saveAsset(db, {
    organizationId,
    productId: product.id,
    kind: "video",
    title: `Ad ${format} · ${written.angle}${language !== "en" ? ` (${language})` : ""}`,
    ext: "mp4",
    bytes: rendered.bytes,
    width,
    height,
    durationMs: rendered.durationMs,
    language,
    spec: { template: "ad", format, angle: written.angle, scenes, specHash: hash, generator: sound.narrated ? "ffmpeg-ad+kokoro" : "ffmpeg-ad", silent: false, narrated: sound.narrated, ...(sound.voice ? { voice: sound.voice } : {}), brandSig: brandSignature(product, kit.signature), ...(opts.angleReason ? { angleReason: opts.angleReason } : {}) },
  });
  const subtitles: Asset[] = [];
  for (const [ext, text] of [["vtt", toVtt(plan.cues)], ["srt", toSrt(plan.cues)]] as const) {
    const { asset } = await saveAsset(db, {
      organizationId,
      productId: product.id,
      kind: "subtitle",
      title: `Subtitles ${format} (${language}, ${ext})`,
      ext,
      bytes: encoder.encode(text),
      language,
      durationMs: rendered.durationMs,
      spec: { forVideoSha: video.sha256, format: ext, specHash: `${hash}-${ext}` },
    });
    subtitles.push(asset);
  }
  return { ok: true, video, subtitles, skipped: false, notes, usedAi: written.usedAi, costMicros };
}

/** The standard kit, run by the agent ("assets" intel task). Never repeats an asset whose spec already exists. */
export async function runCreativeAssets(db: Db, input: IntelInput): Promise<IntelResult> {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) return { summary: "Product not found.", created: 0, usedAi: false, costMicros: 0, blocked: "Product not found." };
  const { org } = ctx;
  const product = await ensureSiteBrand(db, ctx.product);
  const result = await withRun<IntelResult>(
    db,
    { organizationId: org.id, productId: product.id, cycleId: input.cycleId, jobId: input.jobId, agent: "creative", task: "Generate the standard asset kit" },
    async () => {
      const auth = await authorize(db, org, "asset_generation");
      if (auth.decision !== "allow") {
        const why = `Asset generation is not allowed right now (${auth.decision}): ${auth.reasons.join(" ")}`;
        await recordDecision(db, { organizationId: org.id, productId: product.id, actor: "creative", category: "asset_generation", action: "assets.kit", rationale: why, policyDecision: auth.decision, outcome: `blocked: ${auth.decision}` });
        return { summary: why, status: "blocked" as const, value: { summary: why, created: 0, usedAi: false, costMicros: 0, blocked: why } };
      }
      const tagline = product.tagline || product.description.split(/(?<=[.!?])\s/)[0] || product.name;
      const made: string[] = [];
      const skipped: string[] = [];
      const problems: string[] = [];
      const note = (label: string, r: GenResult) => {
        if (!r.ok) problems.push(`${label}: ${r.error}`);
        else (r.skipped ? skipped : made).push(label);
      };
      for (const aspect of ["og", "square", "story", "banner"] as const) {
        note(`headline ${aspect}`, await generateImage(db, org.id, product, { template: "headline", aspect, title: product.name, subtitle: tagline }));
      }
      const features = await verifiedFeatureTitles(db, org.id, product, 3);
      if (features.length >= 3) note("features image", await generateImage(db, org.id, product, { template: "feature", aspect: "og", title: "What you get", bullets: features }));
      const chart = await generateDemandChart(db, org.id, product);
      if (chart.ok) note("demand-signals infographic", chart);
      let usedAi = false;
      let costMicros = 0;
      if (await ffmpegAvailable()) {
        for (const [format, angle] of [["16:9", "pain"], ["9:16", "outcome"]] as const) {
          const v = await generateVideo(db, org.id, product, { format, angle });
          costMicros += v.costMicros;
          if (v.ok) {
            usedAi ||= v.usedAi;
            (v.skipped ? skipped : made).push(`ad video ${format}`);
            problems.push(...v.notes);
          } else problems.push(`video ${format}: ${v.error}`);
        }
      } else problems.push("video: FFmpeg not available, skipped.");
      const summary = `Created ${made.length} asset${made.length === 1 ? "" : "s"}${skipped.length ? `, ${skipped.length} already existed` : ""}${problems.length ? `. Notes: ${problems.join(" | ")}` : ""}`;
      await recordDecision(db, {
        organizationId: org.id,
        productId: product.id,
        actor: "creative",
        category: "asset_generation",
        action: "assets.kit",
        rationale: product.brand.importedAt && !product.brand.importNote ? `Generated the standard asset kit in the brand read from ${product.brand.source ?? "the product's website"} (colours, logo, fonts) and from verified facts.` : "Generated the standard asset kit from the product's brand settings and verified facts.",
        inputs: { made, skipped, problems },
        policyDecision: "allow",
        outcome: made.length ? "done" : "done: nothing new",
      });
      return { summary, usedAi, costMicros, output: { made, skipped, problems }, value: { summary, created: made.length, usedAi, costMicros } };
    },
  );
  return result ?? { summary: "No result", created: 0, usedAi: false, costMicros: 0 };
}
