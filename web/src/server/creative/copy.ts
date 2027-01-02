import { z } from "zod";
import { AD_STORY_CRAFT } from "../media/video-craft";
import type { Db } from "@/db";
import type { Product } from "@/db/schema";
import { runAI } from "../ai/gateway";
import { findKnowledge, productBrief, verifiedFactText } from "../agents/framework";

export type Slide = { headline: string; caption: string };

/** Languages whose script the bundled image font can draw. */
export const LANGUAGES: Record<string, string> = {
  en: "English",
  es: "Spanish",
  fr: "French",
  de: "German",
  pt: "Portuguese",
  it: "Italian",
  nl: "Dutch",
  pl: "Polish",
  sv: "Swedish",
  id: "Indonesian",
  tr: "Turkish",
};

/** Numbers as normalised digit strings ("1,200" -> "1200", "3." -> "3"). */
export function numbersIn(text: string): string[] {
  return (text.match(/\d[\d,.]*/g) ?? []).map((n) => n.replace(/,/g, "").replace(/\.+$/, ""));
}

/** True when every number in the slides also appears in the allowed source text. */
export function slidesRespectNumbers(slides: Slide[], allowedText: string): boolean {
  const allowed = new Set(numbersIn(allowedText));
  return slides.every((s) => numbersIn(`${s.headline} ${s.caption}`).every((n) => allowed.has(n)));
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const sentences = (t: string) => t.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);

/** Plain captions straight from the product's own words. Simpler than AI copy, never invents anything. */
export function fallbackSlides(p: Pick<Product, "name" | "tagline" | "description" | "audience" | "url">, features: string[] = []): Slide[] {
  const sents = sentences(p.description);
  const out: Slide[] = [{ headline: clip(p.name, 60), caption: clip(p.tagline || sents[0] || p.name, 110) }];
  if (sents[0] && sents[0] !== p.tagline) out.push({ headline: "What it is", caption: clip(sents[0], 120) });
  for (const f of features.slice(0, 2)) out.push({ headline: "What you get", caption: clip(f, 110) });
  if (sents[1]) out.push({ headline: "More", caption: clip(sents[1], 120) });
  if (p.audience) out.push({ headline: "Who it is for", caption: clip(p.audience, 110) });
  let host = "";
  try {
    host = p.url ? new URL(p.url).host : "";
  } catch {
    host = "";
  }
  out.push({ headline: p.name, caption: host ? `Learn more at ${host}` : clip(p.tagline || p.name, 110) });
  const slides = out.slice(0, 6);
  // At least four slides: repeat the product line rather than invent content.
  while (slides.length < 4) slides.splice(slides.length - 1, 0, { headline: p.name, caption: clip(p.tagline || p.description || p.name, 110) });
  return slides;
}

export async function verifiedFeatureTitles(db: Db, organizationId: number, product: Product, max = 3): Promise<string[]> {
  const items = await findKnowledge(db, { organizationId, productId: product.id, kinds: ["fact"], statuses: ["verified"], limit: 20 });
  return items.map((k) => k.title.trim()).filter((t) => t.length >= 4 && t.length <= 90 && !/\d{3,}/.test(t)).slice(0, max);
}

const SlidesSchema = z.object({ slides: z.array(z.object({ headline: z.string().min(2).max(70), caption: z.string().min(4).max(140) })).min(4).max(6) });

/** One AI call for slide copy, strictly from verified facts. Falls back to plain captions on any problem. */
export async function writeSlides(
  db: Db,
  input: { organizationId: number; product: Product; features: string[] },
): Promise<{ slides: Slide[]; usedAi: boolean; costMicros: number; note?: string }> {
  const { organizationId, product, features } = input;
  const fallback = fallbackSlides(product, features);
  const brief = await productBrief(db, organizationId, product);
  const out = await runAI(db, {
    organizationId,
    productId: product.id,
    agent: "creative",
    purpose: "creative.captions",
    system:
      "You write the on-screen text for a short silent explainer video. Use ONLY facts in the product brief, and only items marked [verified] or the product description/tagline. " +
      "Do NOT add claims, statistics, numbers, prices, testimonials, awards, customer names or comparisons that are not in the brief. No superlatives like 'best' or '#1'. " +
      "Return 4 to 6 slides: slide 1 introduces the product, the last invites the viewer to learn more. Headline max 8 words, caption max 20 words.",
    prompt: `${brief}\n\nWrite the slides as JSON: {"slides":[{"headline":"","caption":""}]}`,
    schema: SlidesSchema,
    maxTokens: 700,
    temperature: 0.4,
  });
  if (!out.ok) return { slides: fallback, usedAi: false, costMicros: out.costMicros, note: `AI unavailable (${out.message}); used plain captions.` };
  const facts = `${await verifiedFactText(db, organizationId, product)}\n${product.name.toLowerCase()}`;
  if (!slidesRespectNumbers(out.data.slides, facts)) {
    return { slides: fallback, usedAi: true, costMicros: out.costMicros, note: "AI copy contained numbers that are not in verified facts; used plain captions." };
  }
  return { slides: out.data.slides, usedAi: true, costMicros: out.costMicros };
}

/** Translates slide text. Returns null when translation is unavailable or changes the numbers. */
export async function translateSlides(
  db: Db,
  input: { organizationId: number; productId: number; slides: Slide[]; language: string },
): Promise<{ slides: Slide[] | null; costMicros: number; note?: string }> {
  const name = LANGUAGES[input.language];
  if (!name || input.language === "en") return { slides: input.slides, costMicros: 0 };
  const out = await runAI(db, {
    organizationId: input.organizationId,
    productId: input.productId,
    agent: "creative",
    purpose: "creative.translate",
    system: `Translate on-screen video text into ${name}. Keep the meaning exactly; do not add or remove claims or numbers. Keep product names untranslated. Same number of slides, same order.`,
    prompt: JSON.stringify({ slides: input.slides }),
    schema: z.object({ slides: z.array(z.object({ headline: z.string().min(1).max(120), caption: z.string().min(1).max(220) })).length(input.slides.length) }),
    maxTokens: 900,
    temperature: 0.2,
  });
  if (!out.ok) return { slides: null, costMicros: out.costMicros, note: `Translation unavailable: ${out.message}` };
  const source = input.slides.map((s) => `${s.headline} ${s.caption}`).join(" ");
  if (!slidesRespectNumbers(out.data.slides, source)) return { slides: null, costMicros: out.costMicros, note: "Translation changed numbers; discarded." };
  return { slides: out.data.slides, costMicros: out.costMicros };
}

/* ------------------------------------------------------------------ */
/* Ad scripts                                                           */
/* ------------------------------------------------------------------ */

export type AdScene = {
  kind: "hook" | "problem" | "solution" | "feature" | "cta";
  headline: string;
  caption: string;
  /** What the narrator says over this scene (the scenes together tell one short story); missing in plain scenes. */
  say?: string;
};

/** Ad angles: each new ad opens differently, so a product's videos do not repeat themselves. */
export const AD_ANGLES: Record<string, string> = {
  pain: "Open on the everyday frustration the audience has, then show how the product removes it.",
  outcome: "Open on the result the audience wants, then show how the product gets them there.",
  curiosity: "Open with an intriguing, honest statement about the audience's situation that makes them want the next scene.",
  howto: "Open with a quick promise to show how something works, then walk through it in plain steps.",
  identity: "Open by naming who this is for in the audience's own words, so the right people stop scrolling.",
  myth: "Open by naming a common belief the audience holds about the problem, then turn it around with the truth and show how the product fits.",
  beforeafter: "Open on the old way (the everyday struggle), then cut to the better way with the product, in concrete before-and-after scenes.",
  mistake: "Open on one common mistake the audience makes with the problem, why it costs them, and how the product helps avoid it.",
};

/** Plain scenes from the product's own words (fallback when AI is unavailable or its copy fails the checks). */
export function fallbackAdScenes(p: Pick<Product, "name" | "tagline" | "description" | "audience" | "url">, features: string[] = []): AdScene[] {
  const slides = fallbackSlides(p, features);
  return slides.map((s, i) => ({
    kind: i === 0 ? "hook" : i === slides.length - 1 ? "cta" : s.headline === "What you get" ? "feature" : s.headline === "Who it is for" ? "problem" : "solution",
    headline: s.headline,
    caption: s.caption,
  }));
}

/** First scene is the hook, last is the call to action, whatever the AI labelled them. */
export function normalizeScenes(scenes: AdScene[]): AdScene[] {
  return scenes.map((s, i) => ({ ...s, kind: i === 0 ? "hook" : i === scenes.length - 1 ? "cta" : s.kind === "hook" || s.kind === "cta" ? "solution" : s.kind }));
}

const AdSchema = z.object({
  scenes: z
    .array(
      z.object({
        kind: z.enum(["hook", "problem", "solution", "feature", "cta"]),
        headline: z.string().min(2).max(70),
        caption: z.string().min(4).max(140),
        say: z.string().min(2).max(220).optional().catch(undefined),
      }),
    )
    .min(4)
    .max(6),
});

/**
 * One AI call for a short ad: hook, problem, solution, features, call to action, written for this product's audience
 * in its tone and from verified facts only. Falls back to plain scenes on any problem.
 */
export async function writeAdScript(
  db: Db,
  input: { organizationId: number; product: Product; features: string[]; angle?: string },
): Promise<{ scenes: AdScene[]; usedAi: boolean; costMicros: number; angle: string; note?: string }> {
  const { organizationId, product, features } = input;
  const angle = input.angle && AD_ANGLES[input.angle] ? input.angle : "pain";
  const fallback = fallbackAdScenes(product, features);
  const brief = await productBrief(db, organizationId, product);
  let host = "";
  try {
    host = product.url ? new URL(product.url).host.replace(/^www\./, "") : "";
  } catch {
    host = "";
  }
  const out = await runAI(db, {
    organizationId,
    productId: product.id,
    agent: "creative",
    purpose: "creative.ad_script",
    system:
      `You write a short narrated video ad for ${product.name}: the on-screen text and what a narrator says. Many people watch muted, so every scene must also work as text alone. ` +
      `Write for this audience: ${product.audience || "the people described in the brief"}. Tone: ${product.tone}. Sound like the product's maker talking to one person, not like an ad agency. ` +
      "Use ONLY facts in the product brief (items marked [verified], the description and tagline). No invented claims, numbers, prices, testimonials, awards, customer names or comparisons. No superlatives like 'best' or '#1', no hype words like 'revolutionary' or 'game-changing'. " +
      `Structure: 4 to 6 scenes. Scene 1 kind "hook": stops the scroll in at most 6 words. Then "problem" and/or "solution", then 1 or 2 "feature" scenes with concrete benefits, and the last kind "cta": a clear next step${host ? ` that mentions ${host}` : ""}. ` +
      "Headline at most 7 words; caption at most 18 words and adds something the headline does not say. Plain words, no hashtags, no emoji. " +
      "'say' is the narrator's line for the scene: one or two spoken sentences, 8 to 26 words, that go with the text without reading it word for word. " +
      AD_STORY_CRAFT,
    prompt: `${brief}\n\nAngle for this ad: ${AD_ANGLES[angle]}\n\nReturn JSON: {"scenes":[{"kind":"hook","headline":"","caption":"","say":""}]}`,
    schema: AdSchema,
    maxTokens: 900,
    temperature: 0.7,
  });
  if (!out.ok) return { scenes: fallback, usedAi: false, costMicros: out.costMicros, angle, note: `AI unavailable (${out.message}); used plain scenes.` };
  const facts = `${await verifiedFactText(db, organizationId, product)}\n${product.name.toLowerCase()}\n${host}`;
  const scenes = normalizeScenes(out.data.scenes);
  if (!slidesRespectNumbers(scenes.map((s) => ({ headline: s.headline, caption: `${s.caption} ${s.say ?? ""}` })), facts)) {
    return { scenes: fallback, usedAi: true, costMicros: out.costMicros, angle, note: "AI copy contained numbers that are not in verified facts; used plain scenes." };
  }
  return { scenes, usedAi: true, costMicros: out.costMicros, angle };
}
