import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { keywords, type Asset, type AssetKind, type Product } from "@/db/schema";
import { loadOrgProduct, withRun } from "../agents/framework";
import { authorize } from "../autonomy/authorize";
import { recordDecision } from "../autonomy/decisions";
import type { IntelInput, IntelResult } from "../intel/tasks";
import { resolveBrand } from "./brand";
import { translateSlides, verifiedFeatureTitles, writeSlides, type Slide } from "./copy";
import { ASPECTS, renderOgPng, validateOgSpec, type AspectKey, type OgSpec } from "./og";
import { assetWithSpecHash, saveAsset, specHash } from "./storage";
import { barChartSvg, flowSvg, funnelSvg } from "./svg";
import { VIDEO_ASPECT, ffmpegAvailable, planTiming, renderSlideshow, toSrt, toVtt, type VideoFormat } from "./video";

export { renderOgImage, type OgSpec } from "./og";

const SPEC_VERSION = 1;
const encoder = new TextEncoder();

export type GenResult = { ok: true; asset: Asset; skipped: boolean } | { ok: false; error: string };

const kindFor = (spec: OgSpec): AssetKind => (spec.template === "headline" ? (spec.aspect === "og" ? "og_image" : "banner") : spec.template === "steps" ? "diagram" : "infographic");

/** Renders one image template to PNG and stores it. Skips (returns the existing asset) when the same spec was already generated. */
export async function generateImage(db: Db, organizationId: number, product: Product, input: Omit<OgSpec, "productName" | "brand">): Promise<GenResult> {
  const spec: OgSpec = { ...input, productName: product.name, brand: product.brand };
  try {
    validateOgSpec(spec);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  const hash = specHash({ v: SPEC_VERSION, ...input, productName: product.name, brand: resolveBrand(product.brand) });
  const existing = await assetWithSpecHash(db, organizationId, product.id, hash);
  if (existing) return { ok: true, asset: existing, skipped: true };
  const { bytes, width, height } = await renderOgPng(spec);
  const { asset } = await saveAsset(db, {
    organizationId,
    productId: product.id,
    kind: kindFor(spec),
    title: `${spec.title ?? spec.stat?.label ?? spec.template} (${spec.aspect})`,
    ext: "png",
    bytes,
    width,
    height,
    spec: { ...input, specHash: hash, generator: "og-template" },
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

/** One silent explainer video with sidecar subtitles (WebVTT + SRT), from verified facts only. */
export async function generateVideo(
  db: Db,
  organizationId: number,
  product: Product,
  opts: { format?: VideoFormat; language?: string } = {},
): Promise<VideoOutcome> {
  const format = opts.format ?? "16:9";
  if (!VIDEO_ASPECT[format]) return { ok: false, error: "Unknown video format", costMicros: 0 };
  if (!(await ffmpegAvailable())) return { ok: false, error: "FFmpeg not available on this server, so no video was created.", costMicros: 0 };
  const notes: string[] = [];
  let costMicros = 0;
  const features = await verifiedFeatureTitles(db, organizationId, product, 2);
  const written = await writeSlides(db, { organizationId, product, features });
  costMicros += written.costMicros;
  if (written.note) notes.push(written.note);
  let slides: Slide[] = written.slides;
  let language = "en";
  if (opts.language && opts.language !== "en") {
    const t = await translateSlides(db, { organizationId, productId: product.id, slides, language: opts.language });
    costMicros += t.costMicros;
    if (t.slides) {
      slides = t.slides;
      language = opts.language;
    } else notes.push(`${t.note ?? "Translation unavailable"}; the video is in English.`);
  }
  const hash = specHash({ v: SPEC_VERSION, kind: "video", format, language, slides, productName: product.name, brand: resolveBrand(product.brand) });
  const existing = await assetWithSpecHash(db, organizationId, product.id, hash);
  if (existing) return { ok: true, video: existing, subtitles: [], skipped: true, notes, usedAi: written.usedAi, costMicros };

  const aspect: AspectKey = VIDEO_ASPECT[format];
  const frames: Uint8Array[] = [];
  for (const s of slides) {
    const png = await renderOgPng({ template: "headline", aspect, productName: product.name, title: s.headline, subtitle: s.caption, brand: product.brand });
    frames.push(png.bytes);
  }
  const timing = planTiming(slides.map((s) => s.caption));
  const rendered = await renderSlideshow(organizationId, frames, timing);
  if (!rendered.ok) return { ok: false, error: rendered.error, costMicros };
  const { width, height } = ASPECTS[aspect];
  const { asset: video } = await saveAsset(db, {
    organizationId,
    productId: product.id,
    kind: "video",
    title: `Explainer ${format}${language !== "en" ? ` (${language})` : ""}`,
    ext: "mp4",
    bytes: rendered.bytes,
    width,
    height,
    durationMs: rendered.durationMs,
    language,
    spec: { template: "explainer", format, slides, specHash: hash, generator: "ffmpeg-slideshow", silent: true },
  });
  const subtitles: Asset[] = [];
  for (const [ext, text] of [["vtt", toVtt(timing.cues)], ["srt", toSrt(timing.cues)]] as const) {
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
  const { org, product } = ctx;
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
        const v = await generateVideo(db, org.id, product, { format: "16:9" });
        costMicros += v.costMicros;
        if (v.ok) {
          usedAi = v.usedAi;
          (v.skipped ? skipped : made).push("explainer video 16:9");
          problems.push(...v.notes);
        } else problems.push(`video: ${v.error}`);
      } else problems.push("video: FFmpeg not available, skipped.");
      const summary = `Created ${made.length} asset${made.length === 1 ? "" : "s"}${skipped.length ? `, ${skipped.length} already existed` : ""}${problems.length ? `. Notes: ${problems.join(" | ")}` : ""}`;
      await recordDecision(db, {
        organizationId: org.id,
        productId: product.id,
        actor: "creative",
        category: "asset_generation",
        action: "assets.kit",
        rationale: "Generated the standard asset kit from the product's own brand and verified facts.",
        inputs: { made, skipped, problems },
        policyDecision: "allow",
        outcome: made.length ? "done" : "done: nothing new",
      });
      return { summary, usedAi, costMicros, output: { made, skipped, problems }, value: { summary, created: made.length, usedAi, costMicros } };
    },
  );
  return result ?? { summary: "No result", created: 0, usedAi: false, costMicros: 0 };
}
