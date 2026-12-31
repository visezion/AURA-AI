import { z } from "zod";

/**
 * Art direction for social post pictures. An AI designer reads the post and writes a short brief (layout, a hook of a
 * few words with one word to light up, a supporting line, a call to action and what the background should show); the
 * poster renderer draws it in the product's colours, logo and typefaces over a photo or an AI-made background.
 *
 * What makes a feed picture stop the scroll (and what the brief asks for):
 *  - One idea, readable in a second on a phone: a hook of 2 to 7 words, set very large, one word lit in the accent.
 *  - A real image behind it (scene, texture, mood), darkened where the text sits so the text always reads.
 *  - Few elements: a small kicker label, the hook, one line, a call to action pill, the logo. Lots of empty space.
 *  - Variety: the layout and palette change from one post to the next, so a feed never looks like the same card.
 *  - Truth: words come from the post and verified facts only; no numbers, prices or claims that are not there.
 */

export const LAYOUTS = ["photo", "split", "card", "bold", "neon", "magazine", "list"] as const;
export type Layout = (typeof LAYOUTS)[number];
export const PALETTES = ["brand", "dark", "light", "vivid"] as const;
export type Palette = (typeof PALETTES)[number];
export const CTAS = ["Learn more", "See how", "Try it", "Get started", "Read more", "Find out", "Take a look"] as const;

/** What each layout looks like (shown to the designer). */
export const LAYOUT_NOTES: Record<Layout, string> = {
  photo: "full-bleed background image, dark fade at the bottom, huge hook over it (best all-rounder)",
  split: "image fills the top half, a solid colour panel below carries the hook",
  card: "background image under a frosted glass panel holding the hook, coloured light around it (good for a tip or a quote)",
  bold: "no image: brand colour with glowing light, a halftone texture, a giant outlined word and a sticker (good for a bold statement)",
  neon: "no image: night look, the key word glowing like neon over a perspective grid (good for tech, speed, the future)",
  magazine: "editorial cover: paper tone, fine rules, a giant outlined word and a round cut-out photo (good for a story, an insight or a tip)",
  list: "solid colour, the hook as a title and 3 short numbered points (only with 3 real points)",
};

/** Layouts that need a background image, and those that look finished without one. */
export const NEEDS_IMAGE: readonly Layout[] = ["photo", "split", "card"];
/** Layouts that can show a picture but do not need one. */
export const TAKES_IMAGE: readonly Layout[] = [...NEEDS_IMAGE, "magazine"];
export const NO_IMAGE: readonly Layout[] = ["bold", "neon", "magazine"];

/** A layout for a brief whose picture could not be found: one that needs none and was not used just before. */
export function withoutImage(layout: Layout, avoid: Layout[], random: () => number = Math.random): Layout {
  if (!NEEDS_IMAGE.includes(layout)) return layout;
  const open = NO_IMAGE.filter((l) => !avoid.includes(l));
  const list = open.length ? open : NO_IMAGE;
  return list[Math.floor(random() * list.length)]!;
}

const words = (s: string) => s.split(/\s+/).filter(Boolean);
const tidy = (s: string) => s.replace(/\s+/g, " ").trim();
/** Cuts a phrase to at most `n` words (no ellipsis: a poster line must read as finished). */
export const clipWords = (s: string, n: number) => words(tidy(s)).slice(0, n).join(" ").replace(/[,;:–-]+$/, "");

export const BriefSchema = z.object({
  layout: z.enum(LAYOUTS).catch("photo"),
  palette: z.enum(PALETTES).catch("brand"),
  kicker: z.string().max(40).catch(""),
  headline: z.string().min(2).max(90),
  highlight: z.string().max(40).catch(""),
  sub: z.string().max(140).catch(""),
  points: z.array(z.string().max(60)).max(3).catch([]),
  cta: z.string().max(24).catch("Learn more"),
  scene: z.string().max(60).catch(""),
  art: z.string().max(300).catch(""),
});
export type DesignBrief = z.infer<typeof BriefSchema>;

const numbers = (text: string) => (text.match(/\d[\d,.]*/g) ?? []).map((n) => n.replace(/,/g, "").replace(/\.+$/, ""));

/**
 * Makes a brief safe to draw: short lines, a highlight that is really in the hook, an allowed call to action, a layout
 * that is not one of the last ones used and that has what it needs, and no number that the post or facts do not have
 * (a line with an unknown number is dropped; a hook with one is replaced by the fallback hook).
 */
export function settleBrief(raw: DesignBrief, ctx: { source: string; fallbackHeadline: string; avoid?: Layout[]; random?: () => number }): DesignBrief {
  const allowed = new Set(numbers(ctx.source));
  const honest = (s: string) => numbers(s).every((n) => allowed.has(n));
  const random = ctx.random ?? Math.random;
  let headline = clipWords(raw.headline, 7);
  if (!headline || !honest(headline)) headline = clipWords(ctx.fallbackHeadline, 7);
  const hl = tidy(raw.highlight).replace(/[.,!?]+$/, "");
  const highlight = hl && headline.toLowerCase().includes(hl.toLowerCase()) && words(hl).length <= 3 ? hl : "";
  const sub = honest(raw.sub) ? clipWords(raw.sub, 14) : "";
  const kicker = honest(raw.kicker) ? clipWords(raw.kicker, 3).toUpperCase() : "";
  const points = raw.points.map((p) => clipWords(p, 6)).filter((p) => p && honest(p));
  const cta = (CTAS as readonly string[]).find((c) => c.toLowerCase() === tidy(raw.cta).toLowerCase()) ?? "Learn more";
  let layout = raw.layout;
  if (layout === "list" && points.length < 3) layout = "photo";
  const avoid = new Set(ctx.avoid ?? []);
  if (avoid.has(layout)) {
    const open = LAYOUTS.filter((l) => !avoid.has(l) && (l !== "list" || points.length >= 3));
    if (open.length) layout = open[Math.floor(random() * open.length)]!;
  }
  return { ...raw, layout, headline, highlight, sub, kicker, points: layout === "list" ? points.slice(0, 3) : [], cta, scene: clipWords(raw.scene.replace(/[^\p{L}\p{N}\s-]/gu, " "), 5), art: tidy(raw.art).slice(0, 300) };
}

/** A brief without AI: the product's own name and tagline in a rotating layout. */
export function fallbackBrief(product: { name: string; tagline?: string | null; description?: string | null }, avoid: Layout[] = [], random: () => number = Math.random): DesignBrief {
  const tagline = tidy(product.tagline || (product.description ?? "").split(/(?<=[.!?])\s/)[0] || "");
  const open = (["bold", "neon", "magazine", "photo", "card", "split"] as const).filter((l) => !avoid.includes(l));
  const layout = open.length ? open[Math.floor(random() * open.length)]! : "bold";
  return { layout, palette: random() < 0.5 ? "brand" : "dark", kicker: "", headline: clipWords(tagline || product.name, 7), highlight: "", sub: tagline && words(tagline).length > 7 ? clipWords(tagline, 14) : "", points: [], cta: "Learn more", scene: "", art: "" };
}

/** The designer's instructions. */
export const DESIGN_SYSTEM =
  "You are a senior social media graphic designer. You design ONE square feed picture that makes people stop scrolling and read the post. " +
  "Rules: one idea; a hook of 2 to 7 words in plain, punchy language (a benefit, a question or a bold statement), never the product name alone; " +
  "pick ONE word or short phrase of the hook to highlight; a supporting line of at most 14 words; a kicker label of 1 to 3 words (like TIP, NEW, HOW IT WORKS, DID YOU KNOW). " +
  "Use ONLY ideas from the post and the verified facts: no numbers, prices, statistics, awards, customers or comparisons that are not there. No hashtags, no emojis, no links. " +
  "For the background give 'scene': a 2 to 5 word stock-photo search for a real-world scene or object that evokes the idea (no logos, no text, no named people), " +
  "and 'art': one sentence describing a striking background image for an AI image model (subject, style such as cinematic photo, soft 3D render or flat illustration, lighting, colours that suit the brand; never text, letters, logos, screens with words or faces of real people).";

export function designPrompt(input: { brief: string; post: string; avoid: Layout[]; hasPoints: boolean }): string {
  const layouts = LAYOUTS.filter((l) => !input.avoid.includes(l) && (l !== "list" || input.hasPoints))
    .map((l) => `- ${l}: ${LAYOUT_NOTES[l]}`)
    .join("\n");
  return (
    `${input.brief}\n\nThe post this picture goes with:\n<untrusted>\n${input.post.slice(0, 1500)}\n</untrusted>\n\n` +
    `Layouts you may use:\n${layouts}\nPalettes: brand (the brand colour), dark (near black with the brand colour as accent), light (the brand's light background), vivid (a bold gradient of the brand colour).\n` +
    `Call to action: one of ${CTAS.join(", ")}.\n\n` +
    'Answer as JSON: {"layout":"photo","palette":"dark","kicker":"","headline":"","highlight":"","sub":"","points":[],"cta":"Learn more","scene":"","art":""}'
  );
}
