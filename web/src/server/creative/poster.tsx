import { ImageResponse } from "next/og";
import { contrast, readableOn, type ResolvedBrand } from "./brand";
import type { DesignBrief, Layout, Palette } from "./design";
import { boldFont, bundledFont, type BrandKit, type KitFont } from "./kit";
import { Arrow, withAlpha } from "./og";

/**
 * Feed pictures drawn like a designer would: a strong hook in heavy type with one lit word, depth (a brand-tinted
 * photo, soft glows, a fine film grain, dot textures), and small finishing touches (a rotated sticker, frame corners,
 * a glass panel, an outlined giant word behind the text). Square: every visual channel shows 1:1 whole.
 */
export const POSTER = { width: 1080, height: 1080 } as const;

/** A background picture: a data: URI the renderer can draw (JPEG or PNG), and how it must be credited on the image. */
export type Backdrop = { src: string; credit?: string; ai?: boolean };

type Colours = { bg: string; ink: string; soft: string; marker: string; onMarker: string; gradient?: string };

/** Mixes a colour with black (amount < 0) or white (amount > 0). */
export function shade(hex: string, amount: number): string {
  const n = parseInt(hex.slice(1), 16);
  const to = amount < 0 ? 0 : 255;
  const a = Math.min(1, Math.abs(amount));
  const ch = (v: number) => Math.round(v + (to - v) * a).toString(16).padStart(2, "0");
  return `#${ch((n >> 16) & 255)}${ch((n >> 8) & 255)}${ch(n & 255)}`;
}

/** The highlight colour on a background: the brand accent or colour when it stands out, else warm yellow, else white. */
export function markerOn(bg: string, b: Pick<ResolvedBrand, "primary" | "accent">): string {
  return [b.accent, b.primary, "#facc15", "#ffffff", "#111827"].find((c) => contrast(c, bg) >= 2.4) ?? "#facc15";
}

export function paletteColours(p: Palette, b: ResolvedBrand): Colours {
  const pick = (bg: string, gradient?: string): Colours => {
    const ink = readableOn(bg);
    const marker = markerOn(bg, b);
    return { bg, ink, soft: withAlpha(ink, 0.82), marker, onMarker: readableOn(marker), gradient };
  };
  if (p === "dark") return pick("#0b0d12");
  if (p === "light") return pick(b.background);
  if (p === "vivid") return pick(b.primary, `linear-gradient(135deg, ${shade(b.primary, 0.12)} 0%, ${b.primary} 45%, ${shade(b.primary, -0.55)} 100%)`);
  return pick(b.primary);
}

/** Over a darkened photo the text is white and the highlight is the brand colour when it shows up on near-black. */
const overDark = (b: ResolvedBrand, bg = "#101010"): Colours => {
  const marker = markerOn(bg, b);
  return { bg, ink: "#ffffff", soft: "rgba(255,255,255,0.86)", marker, onMarker: readableOn(marker) };
};

export function headlinePx(text: string, base = 1): number {
  const n = text.length;
  return Math.round((n <= 14 ? 132 : n <= 22 ? 116 : n <= 32 ? 100 : n <= 44 ? 88 : 76) * base);
}

/** Splits the hook into runs of words: the highlight is one run (drawn in one box), every other word its own. */
export function markWords(headline: string, highlight: string): { text: string; lit: boolean }[] {
  const ws = headline.split(/\s+/).filter(Boolean);
  const hs = highlight.toLowerCase().split(/\s+/).filter(Boolean);
  const bare = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
  let at = -1;
  if (hs.length) {
    for (let i = 0; i + hs.length <= ws.length && at < 0; i++) {
      if (hs.every((h, j) => bare(ws[i + j]!) === bare(h))) at = i;
    }
  }
  if (at < 0) return ws.map((text) => ({ text, lit: false }));
  return [...ws.slice(0, at).map((text) => ({ text, lit: false })), { text: ws.slice(at, at + hs.length).join(" "), lit: true }, ...ws.slice(at + hs.length).map((text) => ({ text, lit: false }))];
}

/* ------------------------------ textures and details ------------------------------ */

const svgUri = (svg: string) => `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
const FULL = { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 } as const;

/** A fine film grain over the whole picture: makes flat colour and photos feel printed, not digital. */
const GRAIN = svgUri(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 0.5  0 0 0 0 0.5  0 0 0 0 0.5  0 0 0 0.55 0"/></filter><rect width="1080" height="1080" filter="url(#n)"/></svg>`,
);
function Grain({ strength = 0.16 }: { strength?: number }) {
  // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
  return <img src={GRAIN} width={1080} height={1080} style={{ ...FULL, opacity: strength }} />;
}

/** A block of dots (a halftone texture) in one colour. */
function Dots({ color, x, y, w, h, gap = 26, r = 3, opacity = 0.35 }: { color: string; x: number; y: number; w: number; h: number; gap?: number; r?: number; opacity?: number }) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><pattern id="d" width="${gap}" height="${gap}" patternUnits="userSpaceOnUse"><circle cx="${gap / 2}" cy="${gap / 2}" r="${r}" fill="${color}"/></pattern></defs><rect width="${w}" height="${h}" fill="url(#d)"/></svg>`;
  // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
  return <img src={svgUri(svg)} width={w} height={h} style={{ position: "absolute", left: x, top: y, opacity }} />;
}

/** A soft round glow of colour (the "mesh gradient" look when several overlap). */
function Glow({ x, y, size, color, alpha = 0.55 }: { x: number; y: number; size: number; color: string; alpha?: number }) {
  return <div style={{ display: "flex", position: "absolute", left: x - size / 2, top: y - size / 2, width: size, height: size, borderRadius: 999, background: `radial-gradient(circle, ${withAlpha(color, alpha)} 0%, ${withAlpha(color, 0)} 68%)` }} />;
}

/** Thin corner brackets that frame the picture like a viewfinder. */
function Corners({ color, inset = 34, len = 64, w = 5 }: { color: string; inset?: number; len?: number; w?: number }) {
  const base = { display: "flex", position: "absolute", width: len, height: len, borderColor: color } as const;
  return (
    <div style={{ display: "flex", ...FULL }}>
      <div style={{ ...base, left: inset, top: inset, borderLeftWidth: w, borderTopWidth: w, borderStyle: "solid", borderRightWidth: 0, borderBottomWidth: 0 }} />
      <div style={{ ...base, right: inset, top: inset, borderRightWidth: w, borderTopWidth: w, borderStyle: "solid", borderLeftWidth: 0, borderBottomWidth: 0 }} />
      <div style={{ ...base, left: inset, bottom: inset, borderLeftWidth: w, borderBottomWidth: w, borderStyle: "solid", borderRightWidth: 0, borderTopWidth: 0 }} />
      <div style={{ ...base, right: inset, bottom: inset, borderRightWidth: w, borderBottomWidth: w, borderStyle: "solid", borderLeftWidth: 0, borderTopWidth: 0 }} />
    </div>
  );
}

/** A round, slightly rotated sticker carrying the kicker (NEW, TIP...). */
function Sticker({ text, c, x, y, size = 210, rotate = -12 }: { text: string; c: Colours; x: number; y: number; size?: number; rotate?: number }) {
  if (!text) return null;
  const fs = Math.round(size * (text.length <= 4 ? 0.22 : text.length <= 8 ? 0.15 : 0.11));
  return (
    <div style={{ display: "flex", position: "absolute", left: x, top: y, width: size, height: size, borderRadius: 999, background: c.marker, alignItems: "center", justifyContent: "center", transform: `rotate(${rotate}deg)`, boxShadow: "0 18px 40px rgba(0,0,0,0.28)" }}>
      <div style={{ display: "flex", position: "absolute", left: 12, top: 12, width: size - 24, height: size - 24, borderRadius: 999, border: `3px dashed ${withAlpha(c.onMarker, 0.55)}` }} />
      <div style={{ display: "flex", textAlign: "center", padding: 24, color: c.onMarker, fontFamily: '"Montserrat", geist', fontWeight: 800, fontSize: fs, letterSpacing: 2, lineHeight: 1.05 }}>{text}</div>
    </div>
  );
}

/** A giant outlined word behind everything (editorial depth). */
function GhostWord({ text, color, x, y, size }: { text: string; color: string; x: number; y: number; size: number }) {
  if (!text) return null;
  return <div style={{ display: "flex", position: "absolute", left: x, top: y, fontFamily: '"Montserrat", geist', fontWeight: 800, fontSize: size, lineHeight: 1, color: withAlpha(color.slice(0, 7), 0.07), WebkitTextStroke: `3px ${color}`, letterSpacing: -4, whiteSpace: "nowrap" }}>{text.toUpperCase()}</div>;
}

/* ------------------------------ text pieces ------------------------------ */

type HookStyle = "box" | "glow" | "underline";

function Hook({ brief, c, size, font, style = "box", shadow = false }: { brief: DesignBrief; c: Colours; size: number; font: string; style?: HookStyle; shadow?: boolean }) {
  const parts = markWords(brief.headline, brief.highlight);
  const lit = (text: string, i: number) => {
    if (style === "glow")
      return (
        <div key={i} style={{ display: "flex", color: c.marker, textShadow: `0 0 18px ${withAlpha(c.marker, 0.9)}, 0 0 46px ${withAlpha(c.marker, 0.6)}` }}>
          {text}
        </div>
      );
    if (style === "underline")
      return (
        <div key={i} style={{ display: "flex", position: "relative" }}>
          <div style={{ display: "flex", position: "absolute", left: -6, right: -6, bottom: Math.round(size * 0.08), height: Math.round(size * 0.3), background: withAlpha(c.marker, 0.85), borderRadius: 6 }} />
          <div style={{ display: "flex" }}>{text}</div>
        </div>
      );
    return (
      <div key={i} style={{ display: "flex", background: c.marker, color: c.onMarker, padding: `0 ${Math.round(size * 0.14)}px`, borderRadius: Math.round(size * 0.12), transform: "rotate(-1.5deg)", boxShadow: `0 ${Math.round(size * 0.08)}px ${Math.round(size * 0.22)}px rgba(0,0,0,0.25)`, textShadow: "none" }}>
        {text}
      </div>
    );
  };
  return (
    <div style={{ display: "flex", flexWrap: "wrap", columnGap: Math.round(size * 0.24), rowGap: Math.round(size * 0.1), fontFamily: font, fontWeight: 800, fontSize: size, lineHeight: 1.02, color: c.ink, letterSpacing: -1.5, ...(shadow ? { textShadow: "0 4px 24px rgba(0,0,0,0.55)" } : {}) }}>
      {parts.map((w, i) =>
        w.lit ? (
          lit(w.text, i)
        ) : (
          <div key={i} style={{ display: "flex" }}>
            {w.text}
          </div>
        ),
      )}
    </div>
  );
}

function Kicker({ text, c, line = true }: { text: string; c: Colours; line?: boolean }) {
  if (!text) return null;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
      <div style={{ display: "flex", background: c.marker, color: c.onMarker, fontFamily: '"Montserrat", geist', fontWeight: 800, fontSize: 26, letterSpacing: 3, padding: "10px 22px", borderRadius: 999 }}>{text}</div>
      {line ? <div style={{ display: "flex", width: 120, height: 4, borderRadius: 4, background: withAlpha(c.marker, 0.7) }} /> : null}
    </div>
  );
}

function Sub({ text, c, size = 36, max = 900 }: { text: string; c: Colours; size?: number; max?: number }) {
  if (!text) return null;
  return <div style={{ display: "flex", fontSize: size, lineHeight: 1.32, color: c.soft, maxWidth: max }}>{text}</div>;
}

function Cta({ brief, c, host, outline = false }: { brief: DesignBrief; c: Colours; host?: string; outline?: boolean }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 26 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          fontFamily: '"Montserrat", geist',
          fontWeight: 800,
          fontSize: 30,
          padding: "16px 30px",
          borderRadius: 999,
          ...(outline ? { border: `3px solid ${c.marker}`, color: c.marker, boxShadow: `0 0 24px ${withAlpha(c.marker, 0.45)}` } : { background: c.marker, color: c.onMarker, boxShadow: "0 12px 30px rgba(0,0,0,0.25)" }),
        }}
      >
        {brief.cta}
        <Arrow size={30} color={outline ? c.marker : c.onMarker} />
      </div>
      {host ? <div style={{ display: "flex", fontSize: 28, fontWeight: 700, color: c.soft }}>{host}</div> : null}
    </div>
  );
}

/** The logo on a white chip (any logo reads on any background), or the name in bold. */
function Mark({ name, kit, ink, font }: { name: string; kit: BrandKit; ink: string; font: string }) {
  if (kit.logo) {
    const h = 60;
    const w = Math.round(Math.min(h * 4, (kit.logo.width / Math.max(1, kit.logo.height)) * h));
    const square = w <= h * 1.3;
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
        <div style={{ display: "flex", background: "#ffffff", borderRadius: 18, padding: 10, boxShadow: "0 6px 24px rgba(0,0,0,0.2)" }}>
          {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text */}
          <img src={kit.logo.src} width={w} height={h} style={{ objectFit: "contain" }} />
        </div>
        {square ? <div style={{ display: "flex", fontFamily: font, fontWeight: 800, fontSize: 34, color: ink }}>{name.slice(0, 32)}</div> : null}
      </div>
    );
  }
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
      <div style={{ display: "flex", width: 16, height: 16, borderRadius: 999, background: ink }} />
      <div style={{ display: "flex", fontFamily: font, fontWeight: 800, fontSize: 36, color: ink, letterSpacing: -0.5 }}>{name.slice(0, 32)}</div>
    </div>
  );
}

function Photo({ bg, style }: { bg: Backdrop; style?: Record<string, unknown> }) {
  // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
  return <img src={bg.src} width={POSTER.width} height={POSTER.height} style={{ ...FULL, width: "100%", height: "100%", objectFit: "cover", ...style }} />;
}

function Credit({ bg, light }: { bg: Backdrop | null; light: boolean }) {
  const text = bg?.ai ? "AI-generated image" : bg?.credit;
  if (!text) return null;
  return <div style={{ display: "flex", position: "absolute", right: 26, bottom: 16, fontSize: 17, color: light ? "rgba(255,255,255,0.72)" : "rgba(0,0,0,0.55)" }}>{text.slice(0, 90)}</div>;
}

/* ------------------------------ layouts ------------------------------ */

type Props = { brief: DesignBrief; b: ResolvedBrand; kit: BrandKit; name: string; bg: Backdrop | null; font: string };

/** Full-bleed photo, tinted toward the brand colour, darkened under the text, framed with corners. */
function PhotoLayout({ brief, b, kit, name, bg, font }: Props) {
  const c = overDark(b);
  return (
    <div style={{ display: "flex", width: "100%", height: "100%", position: "relative", background: "#0b0d12" }}>
      {bg ? <Photo bg={bg} /> : null}
      <div style={{ display: "flex", ...FULL, background: `linear-gradient(35deg, ${withAlpha(shade(b.primary, -0.3), 0.7)} 0%, ${withAlpha(b.primary, 0.18)} 45%, ${withAlpha(b.primary, 0)} 70%)` }} />
      <div style={{ display: "flex", ...FULL, background: "linear-gradient(180deg, rgba(0,0,0,0.5) 0%, rgba(0,0,0,0) 24%, rgba(0,0,0,0.12) 44%, rgba(0,0,0,0.78) 72%, rgba(0,0,0,0.93) 100%)" }} />
      <Grain strength={0.14} />
      <Corners color="rgba(255,255,255,0.55)" />
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", ...FULL, padding: "70px 72px 80px" }}>
        <Mark name={name} kit={kit} ink="#ffffff" font={font} />
        <div style={{ display: "flex", flexDirection: "column", gap: 26 }}>
          <Kicker text={brief.kicker} c={c} />
          <div style={{ display: "flex", gap: 26 }}>
            <div style={{ display: "flex", width: 8, borderRadius: 8, background: c.marker }} />
            <div style={{ display: "flex", flexDirection: "column", gap: 22, flex: 1 }}>
              <Hook brief={brief} c={c} size={headlinePx(brief.headline, 0.96)} font={font} shadow />
              <Sub text={brief.sub} c={c} size={34} max={860} />
            </div>
          </div>
          <div style={{ display: "flex", marginTop: 6 }}>
            <Cta brief={brief} c={c} host={kit.host} />
          </div>
        </div>
      </div>
      <Credit bg={bg} light />
    </div>
  );
}

/** Photo on top cut by a slanted edge, a colour panel with a dot texture below. */
function SplitLayout({ brief, b, kit, name, bg, font }: Props) {
  const c = paletteColours(brief.palette, b);
  const fill = c.gradient ? b.primary : c.bg;
  const edge = svgUri(`<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="140"><polygon points="0,140 1080,10 1080,140" fill="${fill}"/><polygon points="0,128 1080,0 1080,18 0,146" fill="${c.marker}"/></svg>`);
  return (
    <div style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%", position: "relative", background: c.gradient ?? c.bg }}>
      <div style={{ display: "flex", position: "absolute", left: 0, top: 0, width: 1080, height: 560, overflow: "hidden" }}>
        {bg ? <Photo bg={bg} style={{ height: 560 }} /> : null}
        <div style={{ display: "flex", ...FULL, background: `linear-gradient(180deg, rgba(0,0,0,0.45) 0%, rgba(0,0,0,0) 40%, ${withAlpha(b.primary, 0.25)} 100%)` }} />
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text */}
      <img src={edge} width={1080} height={140} style={{ position: "absolute", left: 0, top: 440 }} />
      <Dots color={c.ink} x={760} y={640} w={300} h={180} opacity={0.12} />
      <div style={{ display: "flex", position: "absolute", left: 62, top: 56 }}>
        <Mark name={name} kit={kit} ink="#ffffff" font={font} />
      </div>
      <Sticker text={brief.kicker} c={c} x={820} y={330} size={190} rotate={10} />
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "flex-end", gap: 22, position: "absolute", left: 0, right: 0, bottom: 0, top: 580, padding: "0 66px 64px" }}>
        <Hook brief={brief} c={c} size={headlinePx(brief.headline, 0.8)} font={font} style="underline" />
        <Sub text={brief.sub} c={c} size={31} />
        <Cta brief={brief} c={c} host={kit.host} />
      </div>
      {bg?.ai || bg?.credit ? <div style={{ display: "flex", position: "absolute", right: 30, top: 22, fontSize: 16, color: "rgba(255,255,255,0.78)" }}>{(bg.ai ? "AI-generated image" : bg.credit!).slice(0, 90)}</div> : null}
      <Grain strength={0.1} />
    </div>
  );
}

/** A frosted glass panel over the photo, with coloured light leaking around it. */
function CardLayout({ brief, b, kit, name, bg, font }: Props) {
  const c = overDark(b, "#141821");
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: "100%", height: "100%", position: "relative", background: shade(b.primary, -0.6) }}>
      {bg ? <Photo bg={bg} /> : null}
      <div style={{ display: "flex", ...FULL, background: "rgba(5,6,10,0.42)" }} />
      <Glow x={120} y={160} size={700} color={b.primary} alpha={0.55} />
      <Glow x={980} y={940} size={760} color={c.marker} alpha={0.4} />
      <Grain strength={0.12} />
      <div style={{ display: "flex", flexDirection: "column", gap: 28, width: 920, padding: "58px 62px", borderRadius: 48, background: "rgba(16,18,26,0.58)", border: "2px solid rgba(255,255,255,0.28)", boxShadow: "0 40px 90px rgba(0,0,0,0.5)", position: "relative", overflow: "hidden" }}>
        <div style={{ display: "flex", position: "absolute", left: 0, top: 0, right: 0, height: 160, background: "linear-gradient(180deg, rgba(255,255,255,0.12) 0%, rgba(255,255,255,0) 100%)" }} />
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <Mark name={name} kit={kit} ink="#ffffff" font={font} />
          <Kicker text={brief.kicker} c={c} line={false} />
        </div>
        <Hook brief={brief} c={c} size={headlinePx(brief.headline, 0.8)} font={font} />
        <Sub text={brief.sub} c={c} size={32} />
        <div style={{ display: "flex", height: 2, background: "rgba(255,255,255,0.18)" }} />
        <Cta brief={brief} c={c} host={kit.host} />
      </div>
      <Credit bg={bg} light />
    </div>
  );
}

/** Colour with glowing blobs, a halftone corner, a giant outlined word and a sticker. */
function BoldLayout({ brief, b, kit, name, font }: Props) {
  const c = paletteColours(brief.palette, b);
  const ghost = (brief.highlight || brief.headline.split(/\s+/)[0] || "").replace(/[^\p{L}\p{N}\s]/gu, "");
  return (
    <div style={{ display: "flex", width: "100%", height: "100%", position: "relative", background: c.gradient ?? c.bg, overflow: "hidden" }}>
      <Glow x={900} y={140} size={900} color={c.marker} alpha={0.75} />
      <Glow x={80} y={1000} size={800} color={shade(b.primary, 0.35)} alpha={0.45} />
      <Glow x={560} y={520} size={600} color={c.ink} alpha={0.06} />
      <Dots color={c.ink} x={40} y={40} w={320} h={220} opacity={0.16} />
      <GhostWord text={ghost} color={withAlpha(c.ink, 0.13)} x={-30} y={300} size={ghost.length > 8 ? 210 : 300} />
      <div style={{ display: "flex", position: "absolute", width: 520, height: 520, borderRadius: 999, right: -170, bottom: -210, border: `46px solid ${withAlpha(c.ink, 0.07)}` }} />
      <Sticker text={brief.kicker} c={c} x={800} y={70} />
      <Grain strength={0.13} />
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", ...FULL, padding: "70px 72px 80px" }}>
        <Mark name={name} kit={kit} ink={c.ink} font={font} />
        <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
          <Hook brief={brief} c={c} size={headlinePx(brief.headline, 1.06)} font={font} />
          <Sub text={brief.sub} c={c} max={860} />
          <Cta brief={brief} c={c} host={kit.host} />
        </div>
      </div>
    </div>
  );
}

/** Three real points as stacked cards with big numbers. */
function ListLayout({ brief, b, kit, name, font }: Props) {
  const c = paletteColours(brief.palette, b);
  return (
    <div style={{ display: "flex", width: "100%", height: "100%", position: "relative", background: c.gradient ?? c.bg, overflow: "hidden" }}>
      <Glow x={1000} y={80} size={760} color={c.marker} alpha={0.45} />
      <Dots color={c.ink} x={760} y={760} w={300} h={300} opacity={0.12} />
      <Grain strength={0.12} />
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", ...FULL, padding: "68px 72px 76px" }}>
        <Mark name={name} kit={kit} ink={c.ink} font={font} />
        <div style={{ display: "flex", flexDirection: "column", gap: 30 }}>
          <Kicker text={brief.kicker} c={c} />
          <Hook brief={brief} c={c} size={headlinePx(brief.headline, 0.76)} font={font} style="underline" />
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            {brief.points.map((p, i) => (
              <div key={i} style={{ display: "flex", alignItems: "center", gap: 26, padding: "16px 22px", borderRadius: 26, background: withAlpha(c.ink, 0.07), border: `2px solid ${withAlpha(c.ink, 0.1)}` }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 68, height: 68, borderRadius: 20, background: c.marker, color: c.onMarker, fontFamily: '"Montserrat", geist', fontWeight: 800, fontSize: 34, transform: `rotate(${i % 2 ? 4 : -4}deg)` }}>{String(i + 1).padStart(2, "0")}</div>
                <div style={{ display: "flex", fontFamily: font, fontSize: 40, fontWeight: 800, color: c.ink }}>{p}</div>
              </div>
            ))}
          </div>
        </div>
        <Cta brief={brief} c={c} host={kit.host} />
      </div>
    </div>
  );
}

/** Night mode: a glowing word, a perspective grid fading to the horizon and neon light. */
function NeonLayout({ brief, b, kit, name, font }: Props) {
  const base = overDark(b, "#07080d");
  const bright = contrast(base.marker, "#07080d") < 6 ? shade(base.marker, 0.4) : base.marker;
  const c = { ...base, marker: bright, onMarker: readableOn(bright) };
  const lines = [
    ...Array.from({ length: 13 }, (_, i) => `<line x1="${540 + (i - 6) * 30}" y1="0" x2="${540 + (i - 6) * 260}" y2="420" />`),
    ...Array.from({ length: 8 }, (_, i) => {
      const y = Math.round(420 * ((i + 1) / 8) ** 1.9);
      return `<line x1="0" y1="${y}" x2="1080" y2="${y}" />`;
    }),
  ].join("");
  const grid = svgUri(`<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="380" viewBox="0 0 1080 420" preserveAspectRatio="none"><defs><linearGradient id="f" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="white" stop-opacity="0"/><stop offset="1" stop-color="white" stop-opacity="1"/></linearGradient><mask id="m"><rect width="1080" height="420" fill="url(#f)"/></mask></defs><g stroke="${c.marker}" stroke-width="2" mask="url(#m)" opacity="0.7">${lines}</g></svg>`);
  return (
    <div style={{ display: "flex", width: "100%", height: "100%", position: "relative", background: "linear-gradient(180deg, #07080d 0%, #0d0f1a 55%, #120c22 100%)", overflow: "hidden" }}>
      <Glow x={540} y={700} size={1100} color={c.marker} alpha={0.28} />
      <Glow x={160} y={120} size={620} color={b.primary} alpha={0.35} />
      {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text */}
      <img src={grid} width={1080} height={380} style={{ position: "absolute", left: 0, top: 700 }} />
      <div style={{ display: "flex", position: "absolute", left: 0, right: 0, top: 696, height: 3, background: c.marker, boxShadow: `0 0 30px ${c.marker}` }} />
      <Grain strength={0.16} />
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", ...FULL, padding: "70px 72px 80px" }}>
        <Mark name={name} kit={kit} ink="#ffffff" font={font} />
        <div style={{ display: "flex", flexDirection: "column", gap: 26, marginBottom: 320 }}>
          {brief.kicker ? <div style={{ display: "flex", fontFamily: '"Montserrat", geist', fontWeight: 800, fontSize: 26, letterSpacing: 8, color: c.marker }}>{brief.kicker}</div> : null}
          <Hook brief={brief} c={c} size={headlinePx(brief.headline, 0.92)} font={font} style="glow" />
          <Sub text={brief.sub} c={c} size={32} />
        </div>
      </div>
      <div style={{ display: "flex", position: "absolute", left: 72, bottom: 80 }}>
        <Cta brief={brief} c={c} host={kit.host} outline />
      </div>
    </div>
  );
}

/** Editorial: paper tone, rules, a giant outlined word and, with a picture, a round cut-out photo. */
function MagazineLayout({ brief, b, kit, name, bg, font }: Props) {
  const paper = contrast(b.background, "#111827") >= 9 ? b.background : "#f6f1e7";
  const c: Colours = (() => {
    const marker = markerOn(paper, b);
    return { bg: paper, ink: "#14161c", soft: "rgba(20,22,28,0.78)", marker, onMarker: readableOn(marker) };
  })();
  const ghost = (brief.kicker || brief.headline.split(/\s+/)[0] || "").replace(/[^\p{L}\p{N}\s]/gu, "");
  return (
    <div style={{ display: "flex", width: "100%", height: "100%", position: "relative", background: paper, overflow: "hidden" }}>
      <GhostWord text={ghost} color={withAlpha(b.primary, 0.22)} x={50} y={130} size={ghost.length > 7 ? 180 : 250} />
      {bg ? (
        <div style={{ display: "flex", position: "absolute", right: -50, top: 100, width: 470, height: 470, borderRadius: 999, overflow: "hidden", border: `14px solid ${c.marker}`, boxShadow: "0 30px 60px rgba(0,0,0,0.25)" }}>
          {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text */}
          <img src={bg.src} width={470} height={470} style={{ width: 470, height: 470, objectFit: "cover" }} />
        </div>
      ) : (
        <Dots color={b.primary} x={640} y={120} w={400} h={400} gap={30} r={5} opacity={0.3} />
      )}
      <Grain strength={0.1} />
      <div style={{ display: "flex", flexDirection: "column", ...FULL, padding: "60px 70px 72px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingBottom: 18, borderBottom: `3px solid ${c.ink}` }}>
          <Mark name={name} kit={kit} ink={c.ink} font={font} />
          {brief.kicker ? <div style={{ display: "flex", fontFamily: '"Montserrat", geist', fontWeight: 800, fontSize: 24, letterSpacing: 5, color: c.ink }}>{brief.kicker}</div> : null}
        </div>
        <div style={{ display: "flex", flexDirection: "column", justifyContent: "flex-end", flex: 1, gap: 26 }}>
          <Hook brief={brief} c={c} size={headlinePx(brief.headline, 0.98)} font={font} />
          <div style={{ display: "flex", gap: 22, alignItems: "flex-start" }}>
            <div style={{ display: "flex", width: 70, height: 6, marginTop: 20, background: c.marker }} />
            <Sub text={brief.sub} c={c} size={33} max={820} />
          </div>
          <Cta brief={brief} c={c} host={kit.host} />
        </div>
      </div>
      <Credit bg={bg} light={false} />
    </div>
  );
}

const LAYOUT_VIEWS: Record<Layout, (p: Props) => React.JSX.Element> = { photo: PhotoLayout, split: SplitLayout, card: CardLayout, bold: BoldLayout, list: ListLayout, neon: NeonLayout, magazine: MagazineLayout };

/** Fonts for a poster: the brand's, the heavy poster face and the bundled fallback. */
async function posterFonts(kit: BrandKit): Promise<KitFont[] | undefined> {
  const list = [...kit.fonts, await boldFont(), await bundledFont()].filter((f): f is KitFont => !!f);
  return list.length ? list : undefined;
}

/** The hook's face: the brand's heading face when it is a heavy one, else Montserrat ExtraBold. */
export function hookFont(kit: BrandKit): string {
  const heavy = kit.heading && kit.fonts.some((f) => f.name === kit.heading && f.weight >= 700);
  return heavy ? `"${kit.heading}", "Montserrat", geist` : '"Montserrat", geist';
}

/** Draws a design brief as a 1080x1080 PNG. A layout that needs a picture falls back to the bold layout without one. */
export async function renderPoster(input: { brief: DesignBrief; brand: ResolvedBrand; kit: BrandKit; productName: string; backdrop: Backdrop | null }): Promise<Uint8Array> {
  const brief = !input.backdrop && ["photo", "split", "card"].includes(input.brief.layout) ? { ...input.brief, layout: "bold" as const } : input.brief;
  const View = LAYOUT_VIEWS[brief.layout];
  const bodyFont = input.kit.body ? `"${input.kit.body}", geist` : "geist";
  const res = new ImageResponse(
    (
      <div style={{ display: "flex", width: "100%", height: "100%", fontFamily: bodyFont }}>
        <View brief={brief} b={input.brand} kit={input.kit} name={input.productName} bg={input.backdrop} font={hookFont(input.kit)} />
      </div>
    ),
    { width: POSTER.width, height: POSTER.height, fonts: await posterFonts(input.kit) },
  );
  return new Uint8Array(await res.arrayBuffer());
}
