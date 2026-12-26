/** Brand palette helpers: colour validation, WCAG contrast and a safe fallback palette. */

/** A web font file kept for rendering only (never served): <sha256>.ttf in the organisation's fonts folder. */
export type BrandFont = { family: string; weight: number; file: string };

export type Brand = {
  primary?: string;
  accent?: string;
  background?: string;
  font?: string;
  logoAssetId?: number;
  /** The site's own hero or social image (og:image), used in ads. */
  heroAssetId?: number;
  /** Real typefaces from the product's site (Google Fonts), drawn in images and videos. */
  fonts?: { heading?: BrandFont; body?: BrandFont };
  /** Where the brand came from and when. */
  source?: string;
  importedAt?: string;
  siteName?: string;
  /** True once a person saved colours by hand: automatic imports then leave the colours alone. */
  manual?: boolean;
  /** Why the last automatic import found nothing (for the Creative Studio). */
  importNote?: string;
};
export type ResolvedBrand = { primary: string; accent: string; background: string; text: string; onPrimary: string; fontKey: string; fontStack: string };

/** System-safe stacks only (no web fonts, no licensing questions). Images use the renderer's bundled font. */
export const FONT_STACKS: Record<string, string> = {
  sans: "system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
  serif: "Georgia, 'Times New Roman', Times, serif",
  mono: "ui-monospace, 'SF Mono', Menlo, Consolas, 'Courier New', monospace",
};

export const DEFAULT_BRAND = { primary: "#0f766e", accent: "#0f766e", background: "#f8fafc" } as const;

const HEX = /^#([0-9a-f]{6})$/i;
export const isHexColor = (v: unknown): v is string => typeof v === "string" && HEX.test(v);

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}
export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
/** Black or white, whichever reads better on `bg` (always at least 4.5:1). */
export function readableOn(bg: string): string {
  return contrast("#ffffff", bg) >= contrast("#111827", bg) ? "#ffffff" : "#111827";
}

export function resolveBrand(brand: Brand | null | undefined): ResolvedBrand {
  const b = brand ?? {};
  const primary = isHexColor(b.primary) ? b.primary.toLowerCase() : DEFAULT_BRAND.primary;
  const background = isHexColor(b.background) ? b.background.toLowerCase() : DEFAULT_BRAND.background;
  const text = readableOn(background);
  let accent = isHexColor(b.accent) ? b.accent.toLowerCase() : primary;
  // Accent is used as text on the background: fall back to the text colour if it would be hard to read.
  if (contrast(accent, background) < 4.5) accent = contrast(primary, background) >= 4.5 ? primary : text;
  const fontKey = b.font && FONT_STACKS[b.font] ? b.font : "sans";
  return { primary, accent, background, text, onPrimary: readableOn(primary), fontKey, fontStack: FONT_STACKS[fontKey]! };
}

/** Returns an error message when a brand a person typed would be unreadable, otherwise null. */
export function checkBrandInput(b: { primary: string; accent: string; background: string; font: string }): string | null {
  for (const [k, v] of Object.entries({ primary: b.primary, accent: b.accent, background: b.background })) {
    if (!isHexColor(v)) return `The ${k} colour must be a hex value like #0f766e.`;
  }
  if (contrast(b.accent, b.background) < 4.5) {
    return `Accent on background has a contrast of ${contrast(b.accent, b.background).toFixed(1)}:1; it needs at least 4.5:1 to be readable.`;
  }
  if (!FONT_STACKS[b.font]) return "Choose one of the listed fonts.";
  return null;
}
