import fs from "node:fs/promises";
import path from "node:path";
import { ImageResponse } from "next/og";
import { bundledFont, ffam, type BrandKit, type KitFont } from "../creative/kit";
import type { NewsCategory } from "./script";

/**
 * Frames for a narrated Short (1080x1920) in a clean social style, not a newsroom one: no channel name, date, category
 * badge, source bar or progress bar on screen (sources and credits are in the description). The hook's title is shown
 * big while the hook is spoken; then only large word-by-word captions, the spoken word lit in the story's accent colour.
 * Over real footage the layer is transparent; without footage the same layout sits on the story's colours.
 */
export const NEWS_W = 1080;
export const NEWS_H = 1920;

export const CATEGORY_STYLE: Record<NewsCategory, { label: string; from: string; to: string; accent: string }> = {
  world: { label: "WORLD", from: "#0b1e4a", to: "#1d4ed8", accent: "#facc15" },
  politics: { label: "POLITICS", from: "#2a0b2e", to: "#7e22ce", accent: "#fde047" },
  business: { label: "BUSINESS", from: "#05271c", to: "#047857", accent: "#fbbf24" },
  tech: { label: "TECH", from: "#160b3a", to: "#4f46e5", accent: "#22d3ee" },
  science: { label: "SCIENCE", from: "#04232b", to: "#0e7490", accent: "#a3e635" },
  health: { label: "HEALTH", from: "#062a16", to: "#15803d", accent: "#fde68a" },
  sports: { label: "SPORTS", from: "#2b0d05", to: "#c2410c", accent: "#fef08a" },
  entertainment: { label: "ENTERTAINMENT", from: "#2e0516", to: "#be185d", accent: "#fde047" },
  other: { label: "TRENDING", from: "#0f172a", to: "#334155", accent: "#facc15" },
};

export type NewsFrame = {
  kind: "hook" | "line" | "outro";
  category: NewsCategory;
  channelName: string;
  dateLabel: string;
  /** Hook: the title. Line: the sentence's on-screen phrase. Outro: closing line. */
  headline: string;
  /** Words being spoken now (empty on the outro). */
  caption: string;
  /** Index of the word in `caption` being spoken this moment; it is highlighted. */
  word?: number;
  /** 0..1 while a new caption pops in (scaled up from smaller and fading in); absent once it holds. */
  pop?: number;
  /** The video's first frames: the title scales in as well. */
  intro?: boolean;
  outlets: string[];
  /** 0..1 position in the video, for the progress bar. */
  progress: number;
  /** Sentence number (1-based) and count, for the step dots. */
  step: number;
  steps: number;
  kit?: BrandKit;
};


const clip = (s: string, n: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Closing line on the last card. */
export const OUTRO_CTA = "Follow for more";

/** Font size that keeps a title inside the frame: long text gets smaller, never below a readable size. */
export function headlineSize(text: string, kind: NewsFrame["kind"]): number {
  const n = text.length;
  if (kind === "hook") return n <= 30 ? 104 : n <= 50 ? 90 : n <= 70 ? 78 : 68;
  return n <= 14 ? 120 : n <= 24 ? 100 : n <= 36 ? 86 : 74;
}

let bold: Promise<KitFont | null> | null = null;
/** Montserrat ExtraBold (SIL Open Font Licence, bundled), the heavy face social captions use. */
function boldFont(): Promise<KitFont | null> {
  bold ??= fs
    .readFile(path.join(process.cwd(), "src/server/media/fonts/Montserrat-ExtraBold.ttf"))
    .then((buf) => ({ name: "Montserrat", data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer, weight: 800 as const, style: "normal" as const }))
    .catch(() => null);
  return bold;
}

/** Fonts for a frame: the brand's, the bold caption face and the bundled fallback for any other glyph. */
async function frameFonts(kit: BrandKit | undefined): Promise<KitFont[] | undefined> {
  const list = [...(kit?.fonts ?? []), await boldFont(), await bundledFont()].filter((f): f is KitFont => !!f);
  return list.length ? list : undefined;
}

/** Captions and titles: the bold caption face (the brand's own face is used for small text). */
const BOLD = { fontFamily: '"Montserrat", geist' } as const;

/** A dark outline so white type reads on any picture (an outline draws several times faster than a shadow). */
const INK = { WebkitTextStroke: "5px rgba(0,0,0,0.92)" } as const;

/** Big caption, centred, the spoken word in the accent colour and a little larger; words still to come slightly dimmed. */
function Caption({ text, word, accent, size, font, pop }: { text: string; word?: number; accent: string; size: number; font: { fontFamily?: string }; pop?: number }) {
  const words = clip(text, 40).split(" ").filter(Boolean);
  const p = pop ?? 1;
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        justifyContent: "center",
        alignItems: "center",
        width: "100%",
        fontSize: size,
        fontWeight: 800,
        lineHeight: 1.15,
        opacity: 0.3 + 0.7 * p,
        transform: `translateY(${Math.round((1 - p) * 40)}px) scale(${(0.82 + 0.18 * p).toFixed(3)})`,
        ...font,
      }}
    >
      {words.map((w, i) => (
        <div
          key={i}
          style={{
            display: "flex",
            margin: "0 12px",
            color: i === word ? accent : "#ffffff",
            opacity: word !== undefined && i > word ? 0.82 : 1,
            fontSize: word !== undefined && i === word ? Math.round(size * 1.12) : size,
            ...INK,
          }}
        >
          {w}
        </div>
      ))}
    </div>
  );
}

/**
 * The layer itself. Safe area for Shorts, TikTok and Reels: nothing in the bottom 440 px or the right 150 px (their
 * buttons and titles), captions at about 60% of the height.
 */
function Layer({ f, credit, background }: { f: NewsFrame; credit?: string; background?: string }) {
  const st = CATEGORY_STYLE[f.category] ?? CATEGORY_STYLE.other;
  const heading = BOLD;
  const body = ffam(f.kit?.body);
  const title = clip(f.headline, 90);
  return (
    <div style={{ display: "flex", flexDirection: "column", width: NEWS_W, height: NEWS_H, color: "#ffffff", position: "relative", ...(background ? { background } : {}), ...body }}>
      {background ? <div style={{ display: "flex", position: "absolute", top: -260, right: -220, width: 760, height: 760, borderRadius: 999, background: "rgba(255,255,255,0.07)" }} /> : null}
      {f.kind === "outro" ? <div style={{ display: "flex", position: "absolute", top: 0, left: 0, width: NEWS_W, height: NEWS_H, background: "rgba(0,0,0,0.6)" }} /> : null}
      <div style={{ display: "flex", flexDirection: "column", width: NEWS_W, height: NEWS_H, padding: "90px 150px 440px 72px", position: "relative" }}>
        <div style={{ display: "flex", height: 40, fontSize: 22, opacity: 0.75, WebkitTextStroke: "1px rgba(0,0,0,0.8)" }}>{credit && f.kind !== "outro" ? clip(credit, 70) : ""}</div>
        {f.kind === "outro" ? (
          <div style={{ display: "flex", flexDirection: "column", flexGrow: 1, justifyContent: "center", alignItems: "center", gap: 34 }}>
            <div style={{ display: "flex", textAlign: "center", justifyContent: "center", fontSize: Math.round(headlineSize(title, "hook") * 0.8), fontWeight: 800, lineHeight: 1.08, ...INK, ...heading }}>{title}</div>
            <div style={{ display: "flex", padding: "18px 40px", borderRadius: 999, background: st.accent, color: "#111111", fontSize: 58, fontWeight: 800, ...heading }}>{OUTRO_CTA}</div>
            <div style={{ display: "flex", fontSize: 34, opacity: 0.85, ...INK }}>Sources and credits in the description</div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", flexGrow: 1 }}>
            {/* the title, big, only while the hook is spoken */}
            <div style={{ display: "flex", height: 760, alignItems: "flex-end", justifyContent: "center" }}>
              {f.kind === "hook" ? (
                <div
                  style={{
                    display: "flex",
                    textAlign: "center",
                    justifyContent: "center",
                    fontSize: headlineSize(title, "hook"),
                    fontWeight: 800,
                    lineHeight: 1.04,
                    letterSpacing: -1,
                    ...INK,
                    ...(f.intro && f.pop !== undefined ? { transform: `scale(${(1.22 - 0.22 * f.pop).toFixed(3)})`, opacity: 0.2 + 0.8 * f.pop } : {}),
                    ...heading,
                  }}
                >
                  {title}
                </div>
              ) : null}
            </div>
            <div style={{ display: "flex", marginTop: 120 }}>{f.caption ? <Caption text={f.caption} word={f.word} accent={st.accent} size={84} font={heading} pop={f.pop} /> : null}</div>
          </div>
        )}
      </div>
    </div>
  );
}

/** A full frame on the story's colours (used when no footage at all could be found). */
export async function renderNewsFrame(f: NewsFrame): Promise<Uint8Array> {
  const st = CATEGORY_STYLE[f.category] ?? CATEGORY_STYLE.other;
  const res = new ImageResponse(<Layer f={f} background={`linear-gradient(160deg, ${st.from} 0%, ${st.to} 100%)`} />, { width: NEWS_W, height: NEWS_H, fonts: await frameFonts(f.kit) });
  return new Uint8Array(await res.arrayBuffer());
}

/** The transparent text layer drawn over real footage, with the credit for the picture on screen. */
export async function renderNewsOverlay(f: NewsFrame & { credit?: string }): Promise<Uint8Array> {
  const res = new ImageResponse(<Layer f={f} credit={f.credit} />, { width: NEWS_W, height: NEWS_H, fonts: await frameFonts(f.kit) });
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Shade laid once over the footage, under the text (drawn once instead of into every text frame): darker towards the
 * bottom where the captions are, and a little at the top for the credit.
 */
export async function renderNewsShade(): Promise<Uint8Array> {
  const res = new ImageResponse(
    (
      <div style={{ display: "flex", flexDirection: "column", width: NEWS_W, height: NEWS_H, justifyContent: "space-between" }}>
        <div style={{ display: "flex", width: NEWS_W, height: 240, background: "linear-gradient(180deg, rgba(0,0,0,0.45) 0%, rgba(0,0,0,0) 100%)" }} />
        <div style={{ display: "flex", width: NEWS_W, height: 1100, background: "linear-gradient(0deg, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0.35) 50%, rgba(0,0,0,0) 100%)" }} />
      </div>
    ),
    { width: NEWS_W, height: NEWS_H },
  );
  return new Uint8Array(await res.arrayBuffer());
}

/** A picture-free background in the story's colours, for a moment no picture was found for. */
export async function renderNewsBackdrop(category: NewsCategory): Promise<Uint8Array> {
  const st = CATEGORY_STYLE[category] ?? CATEGORY_STYLE.other;
  const res = new ImageResponse(
    (
      <div style={{ display: "flex", width: NEWS_W, height: NEWS_H, background: `linear-gradient(160deg, ${st.from} 0%, ${st.to} 100%)`, position: "relative" }}>
        <div style={{ display: "flex", position: "absolute", top: -260, right: -220, width: 760, height: 760, borderRadius: 999, background: "rgba(255,255,255,0.08)" }} />
        <div style={{ display: "flex", position: "absolute", bottom: 380, left: -300, width: 680, height: 680, borderRadius: 999, background: "rgba(0,0,0,0.2)" }} />
      </div>
    ),
    { width: NEWS_W, height: NEWS_H },
  );
  return new Uint8Array(await res.arrayBuffer());
}
