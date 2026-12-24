import { ImageResponse } from "next/og";
import { resolveBrand, type Brand, type ResolvedBrand } from "./brand";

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

function content(spec: OgSpec, b: ResolvedBrand, u: number, wide: boolean) {
  const big = Math.round(72 * u);
  const mid = Math.round(34 * u);
  const small = Math.round(26 * u);
  const titleSize = (t: string) => Math.round(big * (t.length > 70 ? 0.7 : t.length > 40 ? 0.85 : 1));
  if (spec.template === "headline") {
    const title = clip(spec.title ?? "", 110);
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: Math.round(20 * u) }}>
        <div style={{ display: "flex", fontSize: titleSize(title), fontWeight: 800, lineHeight: 1.1, color: b.text }}>{title}</div>
        {spec.subtitle ? <div style={{ display: "flex", fontSize: mid, lineHeight: 1.3, color: b.text, opacity: 0.85 }}>{clip(spec.subtitle, 160)}</div> : null}
      </div>
    );
  }
  if (spec.template === "stat") {
    const s = spec.stat!;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: Math.round(12 * u) }}>
        <div style={{ display: "flex", fontSize: Math.round(big * 1.9), fontWeight: 800, lineHeight: 1, color: b.accent }}>{clip(s.value, 16)}</div>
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
      <div style={{ display: "flex", fontSize: Math.round(big * 0.8), fontWeight: 800, color: b.text }}>{heading}</div>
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
              {numbered ? String(i + 1) : "✓"}
            </div>
            <div style={{ display: "flex", fontSize: itemSize, color: b.text, lineHeight: 1.2 }}>{clip(item, 80)}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Renders a brand-aware template to a next/og ImageResponse (PNG). Safe to use from route handlers
 * (page OG images) and from jobs (`await res.arrayBuffer()`). Throws OgSpecError for invalid specs.
 */
export function renderOgImage(spec: OgSpec): ImageResponse {
  validateOgSpec(spec);
  const { width, height } = ASPECTS[spec.aspect];
  const b = resolveBrand(spec.brand);
  const u = Math.min(width / 1200, height / 630);
  const pad = Math.round(64 * u);
  const wide = width / height > 2;
  return new ImageResponse(
    (
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", width: "100%", height: "100%", background: b.background, padding: pad, position: "relative" }}>
        <div style={{ display: "flex", position: "absolute", left: 0, top: 0, bottom: 0, width: Math.round(16 * u), background: b.primary }} />
        <div style={{ display: "flex" }}>
          <div style={{ display: "flex", padding: `${Math.round(8 * u)}px ${Math.round(20 * u)}px`, borderRadius: 999, background: b.primary, color: b.onPrimary, fontSize: Math.round(28 * u), fontWeight: 700 }}>
            {clip(spec.productName, 40)}
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", flexGrow: 1, paddingTop: Math.round(16 * u), paddingBottom: Math.round(16 * u) }}>{content(spec, b, u, wide)}</div>
      </div>
    ),
    { width, height },
  );
}

export async function renderOgPng(spec: OgSpec): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const res = renderOgImage(spec);
  const { width, height } = ASPECTS[spec.aspect];
  return { bytes: new Uint8Array(await res.arrayBuffer()), width, height };
}
