import { ImageResponse } from "next/og";
import { ffam, renderFonts, type BrandKit } from "../creative/kit";
import type { NewsCategory } from "./script";

/**
 * Frames for a narrated news Short (1080x1920). No news photos or footage (they belong to the outlets): bold type on
 * a colour that changes with the story's category, the on-screen phrase of the current sentence, the words being
 * spoken in a highlighted caption, the outlets named, and a progress bar along the bottom.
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

/** Font size that keeps a headline inside the frame: long text gets smaller, never below a readable size. */
export function headlineSize(text: string, kind: NewsFrame["kind"]): number {
  const n = text.length;
  if (kind === "hook") return n <= 30 ? 104 : n <= 50 ? 90 : n <= 70 ? 78 : 68;
  return n <= 14 ? 120 : n <= 24 ? 100 : n <= 36 ? 86 : 74;
}

export async function renderNewsFrame(f: NewsFrame): Promise<Uint8Array> {
  const st = CATEGORY_STYLE[f.category] ?? CATEGORY_STYLE.other;
  const heading = ffam(f.kit?.heading);
  const body = ffam(f.kit?.body);
  const outlets = f.outlets.slice(0, 3).join(" · ");
  const headline = clip(f.headline, f.kind === "hook" ? 90 : 48);
  const size = headlineSize(headline, f.kind);
  const res = new ImageResponse(
    (
      <div style={{ display: "flex", flexDirection: "column", width: NEWS_W, height: NEWS_H, background: `linear-gradient(160deg, ${st.from} 0%, ${st.to} 100%)`, color: "#ffffff", position: "relative", ...body }}>
        {/* soft shapes so the background is not flat */}
        <div style={{ display: "flex", position: "absolute", top: -260, right: -220, width: 760, height: 760, borderRadius: 999, background: "rgba(255,255,255,0.07)" }} />
        <div style={{ display: "flex", position: "absolute", bottom: 180, left: -300, width: 680, height: 680, borderRadius: 999, background: "rgba(0,0,0,0.18)" }} />
        {/* Shorts safe area: YouTube's title, channel and buttons cover about the bottom 420 px and the right 150 px. */}
        <div style={{ display: "flex", flexDirection: "column", width: NEWS_W, height: NEWS_H, padding: "120px 150px 440px 84px", position: "relative" }}>
          {/* top bar: channel, category and date */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
              <div style={{ display: "flex", width: 22, height: 22, borderRadius: 99, background: "#ef4444" }} />
              <div style={{ display: "flex", fontSize: 38, fontWeight: 800, letterSpacing: 1, ...heading }}>{clip(f.channelName, 26)}</div>
            </div>
            <div style={{ display: "flex", fontSize: 32, opacity: 0.85 }}>{f.dateLabel}</div>
          </div>
          <div style={{ display: "flex", marginTop: 34 }}>
            <div style={{ display: "flex", padding: "12px 26px", borderRadius: 14, background: st.accent, color: "#111111", fontSize: 34, fontWeight: 800, letterSpacing: 3, ...heading }}>
              {f.kind === "hook" ? `TRENDING · ${st.label}` : st.label}
            </div>
          </div>

          {/* headline */}
          <div style={{ display: "flex", flexDirection: "column", flexGrow: 1, justifyContent: "center", gap: 40 }}>
            <div style={{ display: "flex", fontSize: size, fontWeight: 800, lineHeight: 1.05, letterSpacing: -1, textShadow: "0 6px 30px rgba(0,0,0,0.35)", ...heading }}>{headline}</div>
            {f.kind === "line" && f.steps > 1 ? (
              <div style={{ display: "flex", gap: 14 }}>
                {Array.from({ length: f.steps }, (_, i) => (
                  <div key={i} style={{ display: "flex", width: i + 1 === f.step ? 64 : 22, height: 22, borderRadius: 99, background: i + 1 <= f.step ? st.accent : "rgba(255,255,255,0.3)" }} />
                ))}
              </div>
            ) : null}
          </div>

          {/* spoken words */}
          <div style={{ display: "flex", justifyContent: "flex-start", minHeight: 230, alignItems: "center" }}>
            {f.caption ? (
              <div style={{ display: "flex", padding: "24px 36px", borderRadius: 28, background: "rgba(0,0,0,0.55)", fontSize: 70, fontWeight: 800, lineHeight: 1.15, ...heading }}>
                <span style={{ color: st.accent }}>{clip(f.caption, 40)}</span>
              </div>
            ) : f.kind === "outro" ? (
              <div style={{ display: "flex", fontSize: 46, opacity: 0.92 }}>Sources and links in the description</div>
            ) : null}
          </div>

          {/* sources and progress */}
          <div style={{ display: "flex", flexDirection: "column", gap: 22, marginTop: 30 }}>
            <div style={{ display: "flex", fontSize: 32, opacity: 0.9 }}>{outlets ? `Sources: ${clip(outlets, 60)}` : ""}</div>
            <div style={{ display: "flex", width: "100%", height: 12, borderRadius: 99, background: "rgba(255,255,255,0.25)" }}>
              <div style={{ display: "flex", width: `${Math.round(Math.max(0.02, Math.min(1, f.progress)) * 1000) / 10}%`, height: 12, borderRadius: 99, background: st.accent }} />
            </div>
          </div>
        </div>
      </div>
    ),
    { width: NEWS_W, height: NEWS_H, fonts: await renderFonts(f.kit) },
  );
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * The text layer drawn over real footage (transparent PNG): shaded top and bottom so white type stays readable on any
 * picture, the channel and date, the category, the credit for the picture on screen, the sentence's on-screen phrase,
 * the words being spoken, the outlets and the progress bar. The outro darkens the whole picture for the closing line.
 */
export async function renderNewsOverlay(f: NewsFrame & { credit?: string }): Promise<Uint8Array> {
  const st = CATEGORY_STYLE[f.category] ?? CATEGORY_STYLE.other;
  const heading = ffam(f.kit?.heading);
  const body = ffam(f.kit?.body);
  const outlets = f.outlets.slice(0, 3).join(" · ");
  const headline = clip(f.headline, f.kind === "line" ? 48 : 90);
  const size = Math.round(headlineSize(headline, f.kind) * (f.kind === "line" ? 0.8 : 0.85));
  const res = new ImageResponse(
    (
      <div style={{ display: "flex", flexDirection: "column", width: NEWS_W, height: NEWS_H, color: "#ffffff", position: "relative", ...body }}>
        <div style={{ display: "flex", position: "absolute", top: 0, left: 0, width: NEWS_W, height: 560, background: "linear-gradient(180deg, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0.35) 55%, rgba(0,0,0,0) 100%)" }} />
        <div style={{ display: "flex", position: "absolute", bottom: 0, left: 0, width: NEWS_W, height: 1180, background: "linear-gradient(0deg, rgba(0,0,0,0.9) 0%, rgba(0,0,0,0.7) 45%, rgba(0,0,0,0) 100%)" }} />
        {f.kind === "outro" ? <div style={{ display: "flex", position: "absolute", top: 0, left: 0, width: NEWS_W, height: NEWS_H, background: "rgba(0,0,0,0.55)" }} /> : null}
        <div style={{ display: "flex", flexDirection: "column", width: NEWS_W, height: NEWS_H, padding: "110px 150px 440px 72px", position: "relative" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
              <div style={{ display: "flex", width: 22, height: 22, borderRadius: 99, background: "#ef4444" }} />
              <div style={{ display: "flex", fontSize: 38, fontWeight: 800, letterSpacing: 1, textShadow: "0 2px 12px rgba(0,0,0,0.6)", ...heading }}>{clip(f.channelName, 26)}</div>
            </div>
            <div style={{ display: "flex", fontSize: 32, opacity: 0.9, textShadow: "0 2px 12px rgba(0,0,0,0.6)" }}>{f.dateLabel}</div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 18, marginTop: 30 }}>
            <div style={{ display: "flex", padding: "10px 24px", borderRadius: 12, background: st.accent, color: "#111111", fontSize: 32, fontWeight: 800, letterSpacing: 3, ...heading }}>
              {f.kind === "hook" ? `TRENDING · ${st.label}` : st.label}
            </div>
          </div>
          {f.credit ? <div style={{ display: "flex", marginTop: 16, fontSize: 24, opacity: 0.85, textShadow: "0 2px 10px rgba(0,0,0,0.7)" }}>{clip(f.credit, 70)}</div> : null}

          <div style={{ display: "flex", flexGrow: 1 }} />

          <div style={{ display: "flex", flexDirection: "column", gap: 30 }}>
            <div style={{ display: "flex", fontSize: size, fontWeight: 800, lineHeight: 1.05, letterSpacing: -1, textShadow: "0 4px 24px rgba(0,0,0,0.75)", ...heading }}>{headline}</div>
            {f.kind === "line" && f.steps > 1 ? (
              <div style={{ display: "flex", gap: 12 }}>
                {Array.from({ length: f.steps }, (_, i) => (
                  <div key={i} style={{ display: "flex", width: i + 1 === f.step ? 56 : 18, height: 18, borderRadius: 99, background: i + 1 <= f.step ? st.accent : "rgba(255,255,255,0.4)" }} />
                ))}
              </div>
            ) : null}
            <div style={{ display: "flex", minHeight: 200, alignItems: "flex-start" }}>
              {f.caption ? (
                <div style={{ display: "flex", padding: "20px 32px", borderRadius: 24, background: "rgba(0,0,0,0.62)", fontSize: 64, fontWeight: 800, lineHeight: 1.15, ...heading }}>
                  <span style={{ color: st.accent }}>{clip(f.caption, 40)}</span>
                </div>
              ) : f.kind === "outro" ? (
                <div style={{ display: "flex", fontSize: 44, opacity: 0.95 }}>Sources, credits and links in the description</div>
              ) : null}
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 20, marginTop: 20 }}>
            <div style={{ display: "flex", fontSize: 30, opacity: 0.9 }}>{outlets ? `Sources: ${clip(outlets, 60)}` : ""}</div>
            <div style={{ display: "flex", width: "100%", height: 12, borderRadius: 99, background: "rgba(255,255,255,0.3)" }}>
              <div style={{ display: "flex", width: `${Math.round(Math.max(0.02, Math.min(1, f.progress)) * 1000) / 10}%`, height: 12, borderRadius: 99, background: st.accent }} />
            </div>
          </div>
        </div>
      </div>
    ),
    { width: NEWS_W, height: NEWS_H, fonts: await renderFonts(f.kit) },
  );
  return new Uint8Array(await res.arrayBuffer());
}

/** A picture-free background in the story's colours, for a sentence no suitable picture was found for. */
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
