import { z } from "zod";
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
