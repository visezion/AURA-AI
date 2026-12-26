import { ImageResponse } from "next/og";
import { resolveBrand, type Brand, type ResolvedBrand } from "./brand";
import { family, ffam, renderFonts, type BrandKit, type KitFont } from "./kit";

export const ASPECTS = {
  og: { width: 1200, height: 630, label: "Open Graph 1200x630" },
  square: { width: 1080, height: 1080, label: "Square 1080x1080" },
  story: { width: 1080, height: 1920, label: "Story 1080x1920" },
  banner: { width: 1500, height: 500, label: "Banner 1500x500" },
  video169: { width: 1280, height: 720, label: "Video 16:9" },
  video916: { width: 720, height: 1280, label: "Video 9:16" },
  video11: { width: 720, height: 720, label: "Video 1:1" },
} as const;
export type AspectKey = keyof typeof ASPECTS;
export const IMAGE_ASPECTS = ["og", "square", "story", "banner"] as const satisfies readonly AspectKey[];
export const TEMPLATES = ["headline", "feature", "stat", "steps"] as const;
export type TemplateKey = (typeof TEMPLATES)[number];

export type OgSpec = {
  template: TemplateKey;
  aspect: AspectKey;
  productName: string;
  title?: string;
  subtitle?: string;
  /** feature: verified feature bullets (max 3). */
  bullets?: string[];
  /** stat: a real number with the source it came from. */
  stat?: { value: string; label: string; source: string };
  /** steps: how it works (max 4). */
  steps?: string[];
  brand?: Brand | null;
};

export class OgSpecError extends Error {}

const clip = (s: string, n: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Validates a spec; throws OgSpecError. A stat without a source (or without a digit) is refused. */
export function validateOgSpec(spec: OgSpec): void {
  if (!ASPECTS[spec.aspect]) throw new OgSpecError("Unknown aspect ratio");
  if (!TEMPLATES.includes(spec.template)) throw new OgSpecError("Unknown template");
  if (!spec.productName.trim()) throw new OgSpecError("Product name is required");
  if (spec.template === "headline" && !spec.title?.trim()) throw new OgSpecError("A headline needs a title");
  if (spec.template === "feature" && (spec.bullets ?? []).filter((b) => b.trim()).length < 1) throw new OgSpecError("The feature template needs at least one verified feature");
  if (spec.template === "steps" && (spec.steps ?? []).filter((b) => b.trim()).length < 2) throw new OgSpecError("The steps template needs at least two steps");
  if (spec.template === "stat") {
    const s = spec.stat;
    if (!s || !/\d/.test(s.value ?? "")) throw new OgSpecError("A stat must be a real number");
    if (!s.source?.trim()) throw new OgSpecError("A stat needs a source line; unsourced numbers are not allowed");
    if (!s.label?.trim()) throw new OgSpecError("A stat needs a label");
  }
}

function content(spec: OgSpec, b: ResolvedBrand, u: number, wide: boolean, headingFont?: string) {
  const big = Math.round(72 * u);
  const mid = Math.round(34 * u);
  const small = Math.round(26 * u);
  const titleSize = (t: string) => Math.round(big * (t.length > 70 ? 0.7 : t.length > 40 ? 0.85 : 1));
  if (spec.template === "headline") {
    const title = clip(spec.title ?? "", 110);
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: Math.round(20 * u) }}>
        <div style={{ display: "flex", fontSize: titleSize(title), fontWeight: 800, lineHeight: 1.1, color: b.text, ...(headingFont ? { fontFamily: headingFont } : {}) }}>{title}</div>
        {spec.subtitle ? <div style={{ display: "flex", fontSize: mid, lineHeight: 1.3, color: b.text, opacity: 0.85 }}>{clip(spec.subtitle, 160)}</div> : null}
      </div>
    );
  }
  if (spec.template === "stat") {
    const s = spec.stat!;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: Math.round(12 * u) }}>
        <div style={{ display: "flex", fontSize: Math.round(big * 1.9), fontWeight: 800, lineHeight: 1, color: b.accent, ...(headingFont ? { fontFamily: headingFont } : {}) }}>{clip(s.value, 16)}</div>
        <div style={{ display: "flex", fontSize: mid, lineHeight: 1.25, color: b.text }}>{clip(s.label, 120)}</div>
        <div style={{ display: "flex", fontSize: small, color: b.text, opacity: 0.8 }}>{`Source: ${clip(s.source, 120)}`}</div>
      </div>
    );
  }
  const list = spec.template === "feature" ? (spec.bullets ?? []).slice(0, 3) : (spec.steps ?? []).slice(0, 4);
  const numbered = spec.template === "steps";
  const heading = clip(spec.title ?? (numbered ? "How it works" : "What you get"), 70);
  const itemSize = Math.round((wide ? 30 : 36) * u * (list.length > 3 ? 0.9 : 1));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: Math.round(18 * u) }}>
      <div style={{ display: "flex", fontSize: Math.round(big * 0.8), fontWeight: 800, color: b.text, ...(headingFont ? { fontFamily: headingFont } : {}) }}>{heading}</div>
      <div style={{ display: "flex", flexDirection: wide && list.length > 2 && u < 0.7 ? "row" : "column", gap: Math.round(14 * u) }}>
        {list.map((item, i) => (
          <div key={i} style={{ display: "flex", alignItems: "center", gap: Math.round(16 * u) }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: Math.round(46 * u),
                height: Math.round(46 * u),
                borderRadius: 999,
                background: b.primary,
                color: b.onPrimary,
                fontSize: Math.round(26 * u),
                fontWeight: 800,
              }}
            >
              {numbered ? String(i + 1) : <Check size={Math.round(28 * u)} color={b.onPrimary} />}
            </div>
            <div style={{ display: "flex", fontSize: itemSize, color: b.text, lineHeight: 1.2 }}>{clip(item, 80)}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** A check mark drawn as a shape (the bundled font has no ✓ glyph). */
export function Check({ size, color }: { size: number; color: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <path d="M5 12.5l4.5 4.5L19 7.5" stroke={color} strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** A right arrow drawn as a shape (not every brand font has →). */
export function Arrow({ size, color }: { size: number; color: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <path d="M4 12h15M13 6l6 6-6 6" stroke={color} strokeWidth={2.6} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Hex colour with alpha, for overlays and soft glows. */
export const withAlpha = (hex: string, a: number) => `${hex}${Math.round(Math.max(0, Math.min(1, a)) * 255).toString(16).padStart(2, "0")}`;

/** The product's mark: its logo next to its name when it has one, otherwise the name in a brand pill. */
export function BrandMark({ name, b, kit, size }: { name: string; b: ResolvedBrand; kit?: BrandKit; size: number }) {
  if (kit?.logo) {
    const h = Math.round(size * 1.5);
    const w = Math.round(Math.min(h * 4, (kit.logo.width / Math.max(1, kit.logo.height)) * h));
    const square = w <= h * 1.3;
    return (
      <div style={{ display: "flex", alignItems: "center", gap: Math.round(size * 0.45) }}>
        {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text */}
        <img src={kit.logo.src} width={w} height={h} style={{ objectFit: "contain", borderRadius: square ? Math.round(h * 0.18) : 0 }} />
        {square ? <div style={{ display: "flex", fontSize: size, fontWeight: 800, color: b.text, ...ffam(kit.heading) }}>{clip(name, 40)}</div> : null}
      </div>
    );
  }
  return (
    <div style={{ display: "flex", padding: `${Math.round(size * 0.28)}px ${Math.round(size * 0.7)}px`, borderRadius: 999, background: b.primary, color: b.onPrimary, fontSize: size, fontWeight: 700, ...ffam(kit?.heading) }}>
      {clip(name, 40)}
    </div>
  );
}

/**
 * Renders a brand-aware template to a next/og ImageResponse (PNG). Safe to use from route handlers
 * (page OG images) and from jobs (`await res.arrayBuffer()`). Throws OgSpecError for invalid specs.
 * With a brand kit it draws the product's logo, typefaces and site address.
 */
export function renderOgImage(spec: OgSpec, opts: { kit?: BrandKit; fonts?: KitFont[] } = {}): ImageResponse {
  validateOgSpec(spec);
  const { kit } = opts;
  const { width, height } = ASPECTS[spec.aspect];
  const b = resolveBrand(spec.brand);
  const u = Math.min(width / 1200, height / 630);
  const pad = Math.round(64 * u);
  const wide = width / height > 2;
  return new ImageResponse(
    (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          width: "100%",
          height: "100%",
          background: kit ? `radial-gradient(circle at 100% 0%, ${withAlpha(b.primary, 0.13)} 0%, ${b.background} 60%)` : b.background,
          padding: pad,
          position: "relative",
          ...ffam(kit?.body),
        }}
      >
        <div style={{ display: "flex", position: "absolute", left: 0, top: 0, bottom: 0, width: Math.round(16 * u), background: b.primary }} />
        <div style={{ display: "flex" }}>
          <BrandMark name={spec.productName} b={b} kit={kit} size={Math.round(28 * u)} />
        </div>
        <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", flexGrow: 1, paddingTop: Math.round(16 * u), paddingBottom: Math.round(16 * u) }}>{content(spec, b, u, wide, family(kit?.heading))}</div>
        {kit?.host ? (
          <div style={{ display: "flex", position: "absolute", right: pad, bottom: Math.round(pad * 0.6), fontSize: Math.round(22 * u), fontWeight: 700, color: b.accent }}>{kit.host}</div>
        ) : null}
      </div>
    ),
    { width, height, fonts: opts.fonts },
  );
}

export async function renderOgPng(spec: OgSpec, kit?: BrandKit): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const res = renderOgImage(spec, { kit, fonts: await renderFonts(kit) });
  const { width, height } = ASPECTS[spec.aspect];
  return { bytes: new Uint8Array(await res.arrayBuffer()), width, height };
}
