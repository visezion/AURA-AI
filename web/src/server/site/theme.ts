/** Brand colours for AURA-hosted pages, with WCAG contrast checks and safe fallbacks. */

export type SiteTheme = {
  primary: string;
  accent: string;
  background: string;
  text: string;
  muted: string;
  /** Text colour to put on a `primary` button. */
  onPrimary: string;
  /** Colour for links and headings accents on `background` (always >= 4.5:1). */
  link: string;
};

const DEFAULTS = { primary: "#0f766e", accent: "#0d9488", background: "#fafaf9" };
const DARK = "#1c1917";
const LIGHT = "#ffffff";

export function normalizeHex(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const v = input.trim();
  if (/^#[0-9a-f]{6}$/i.test(v)) return v.toLowerCase();
  const m = v.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
  return m ? `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}`.toLowerCase() : null;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two #rrggbb colours (1..21). */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const bestOn = (bg: string) => (contrastRatio(bg, DARK) >= contrastRatio(bg, LIGHT) ? DARK : LIGHT);

export function resolveTheme(brand: { primary?: string; accent?: string; background?: string } | null | undefined): SiteTheme {
  const background = normalizeHex(brand?.background) ?? DEFAULTS.background;
  const text = bestOn(background);
  let primary = normalizeHex(brand?.primary) ?? DEFAULTS.primary;
  // The primary colour must carry readable button text.
  if (contrastRatio(primary, bestOn(primary)) < 4.5) primary = DEFAULTS.primary;
  const accent = normalizeHex(brand?.accent) ?? DEFAULTS.accent;
  const link = contrastRatio(primary, background) >= 4.5 ? primary : text;
  const muted = contrastRatio(background, "#57534e") >= 4.5 ? "#57534e" : contrastRatio(background, "#d6d3d1") >= 4.5 ? "#d6d3d1" : text;
  return { primary, accent, background, text, muted, onPrimary: bestOn(primary), link };
}

export function themeStyle(t: SiteTheme): Record<string, string> {
  return {
    "--site-primary": t.primary,
    "--site-accent": t.accent,
    "--site-bg": t.background,
    "--site-text": t.text,
    "--site-muted": t.muted,
    "--site-on-primary": t.onPrimary,
    "--site-link": t.link,
  };
}
