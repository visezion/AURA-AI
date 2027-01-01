import { ImageResponse } from "next/og";
import { z } from "zod";
import { boldFont, bundledFont, type BrandKit, type KitFont } from "../creative/kit";
import { CATEGORY_STYLE, NEWS_H, NEWS_W } from "./frames";
import type { NewsCategory } from "./script";

/**
 * Animated explainer graphics for a Short, designed by the AI director and drawn by Aura: a number that counts up, a bar
 * comparison, two sides against each other, a timeline or the key points. The AI only fills in one of these templates
 * (it never writes code that runs); every number has to appear in the news sources (see `graphicNumbersOk`). Drawn
 * with Satori like the captions, a frame at a time while it animates, then held; the captions sit below it.
 */

const label = (n: number) => z.string().trim().min(1).max(n);
export const GraphicSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("number"), value: z.string().trim().regex(/^\d{1,9}(?:[.,]\d{1,3})*$/), prefix: z.string().trim().max(3).optional(), suffix: z.string().trim().max(14).optional(), label: label(44) }),
  z.object({ type: z.literal("bars"), title: label(44), unit: z.string().trim().max(12).optional(), items: z.array(z.object({ label: label(20), value: z.number().nonnegative().max(1e12) })).min(2).max(4) }),
  z.object({ type: z.literal("versus"), title: label(44).optional(), left: z.object({ label: label(20), value: label(16) }), right: z.object({ label: label(20), value: label(16) }) }),
  z.object({ type: z.literal("timeline"), title: label(44).optional(), steps: z.array(z.object({ when: label(16), what: label(34) })).min(2).max(4) }),
  z.object({ type: z.literal("points"), title: label(44), items: z.array(label(30)).min(2).max(3) }),
]);
export type Graphic = z.infer<typeof GraphicSchema>;
export const GRAPHIC_TYPES = ["number", "bars", "versus", "timeline", "points"] as const;

/** Number tokens in a text, normalised ("1,200" and "1200" match; "4.5" stays "4.5"). */
export function numbersIn(text: string): string[] {
  return (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) => n.replace(/,(?=\d{3}(?:\D|$))/g, "").replace(/,/g, "."));
}

/** All text a graphic shows. */
export function graphicText(g: Graphic): string {
  switch (g.type) {
    case "number":
      return `${g.prefix ?? ""}${g.value}${g.suffix ?? ""} ${g.label}`;
    case "bars":
      return [g.title, g.unit ?? "", ...g.items.map((i) => `${i.label} ${i.value}`)].join(" ");
    case "versus":
      return [g.title ?? "", g.left.label, g.left.value, g.right.label, g.right.value].join(" ");
    case "timeline":
      return [g.title ?? "", ...g.steps.map((s) => `${s.when} ${s.what}`)].join(" ");
    case "points":
      return [g.title, ...g.items].join(" ");
  }
}

/** True when every number the graphic shows is stated in the sources or the checked narration (nothing invented). */
export function graphicNumbersOk(g: Graphic, facts: string): boolean {
  const known = new Set(numbersIn(facts));
  return numbersIn(graphicText(g)).every((n) => known.has(n));
}

/** Seconds the graphic animates before it holds: longer for more items, never more than most of its shot. */
export function animSeconds(g: Graphic, shotS: number): number {
  const base = g.type === "timeline" ? 0.35 + 0.4 * g.steps.length : g.type === "points" ? 0.35 + 0.4 * g.items.length : g.type === "bars" ? 1.3 : 1.0;
  return Math.max(0.3, Math.min(base, shotS * 0.7));
}

/** Frames to draw: the animation at 15 per second (each shown for two video frames), then one held frame. */
export function graphicTimeline(g: Graphic, shotS: number): { t: number; seconds: number }[] {
  const anim = animSeconds(g, shotS);
  const n = Math.max(2, Math.round(anim * 15));
  const out = Array.from({ length: n }, (_, k) => ({ t: k / n, seconds: anim / n }));
  out.push({ t: 1, seconds: Math.max(0.04, shotS - anim) });
  return out;
}

const ease = (t: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);
/** 0..1 progress of item k of n, staggered over the animation. */
const stagger = (t: number, k: number, n: number) => ease((t - (k / n) * 0.7) / 0.45);

/** The number as it counts up: same decimals as written, thousands separated. */
export function countUp(value: string, t: number): string {
  if (t >= 1) return value;
  const norm = numbersIn(value)[0] ?? value;
  const v = Number(norm);
  if (!Number.isFinite(v)) return value;
  const decimals = norm.includes(".") ? norm.split(".")[1]!.length : 0;
  return (v * ease(t)).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

const BOLD = { fontFamily: '"Montserrat", geist' } as const;
const SOFT = "rgba(255,255,255,0.78)";

async function fonts(kit?: BrandKit): Promise<KitFont[] | undefined> {
  const list = [...(kit?.fonts ?? []), await boldFont(), await bundledFont()].filter((f): f is KitFont => !!f);
  return list.length ? list : undefined;
}

function Title({ text, accent, t }: { text?: string; accent: string; t: number }) {
  if (!text) return null;
  const p = ease(t * 3);
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 18, opacity: p, transform: `translateY(${Math.round((1 - p) * 24)}px)` }}>
      <div style={{ display: "flex", width: Math.round(120 * p), height: 10, borderRadius: 99, background: accent }} />
      <div style={{ display: "flex", fontSize: 56, fontWeight: 800, lineHeight: 1.1, color: "#ffffff", ...BOLD }}>{text}</div>
    </div>
  );
}

function NumberView({ g, accent, t }: { g: Extract<Graphic, { type: "number" }>; accent: string; t: number }) {
  const shown = `${g.prefix ?? ""}${countUp(g.value, t)}`;
  const size = shown.length + (g.suffix?.length ?? 0) <= 6 ? 260 : shown.length + (g.suffix?.length ?? 0) <= 10 ? 190 : 140;
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 28 }}>
      <div style={{ display: "flex", alignItems: "baseline", color: accent, fontWeight: 800, lineHeight: 1, letterSpacing: -4, ...BOLD }}>
        <div style={{ display: "flex", fontSize: size }}>{shown}</div>
        {g.suffix ? <div style={{ display: "flex", fontSize: Math.round(size * 0.42), marginLeft: 14, color: "#ffffff" }}>{g.suffix}</div> : null}
      </div>
      <div style={{ display: "flex", width: Math.round(560 * ease(t)), height: 12, borderRadius: 99, background: accent }} />
      <div style={{ display: "flex", textAlign: "center", justifyContent: "center", fontSize: 52, fontWeight: 800, color: "#ffffff", lineHeight: 1.15, opacity: ease(t * 2), ...BOLD }}>{g.label}</div>
    </div>
  );
}

function BarsView({ g, accent, t }: { g: Extract<Graphic, { type: "bars" }>; accent: string; t: number }) {
  const max = Math.max(...g.items.map((i) => i.value), 1);
  const fmt = (v: number) => `${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}${g.unit ? (g.unit === "%" ? "%" : ` ${g.unit}`) : ""}`;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 44, width: "100%" }}>
      <Title text={g.title} accent={accent} t={t} />
      {g.items.map((it, k) => {
        const p = stagger(t, k, g.items.length);
        const top = it.value === max;
        return (
          <div key={k} style={{ display: "flex", flexDirection: "column", gap: 12, opacity: 0.2 + 0.8 * Math.min(1, p * 2) }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 40, fontWeight: 800, color: "#ffffff", ...BOLD }}>
              <div style={{ display: "flex" }}>{it.label}</div>
              <div style={{ display: "flex", color: top ? accent : SOFT }}>{fmt(it.value)}</div>
            </div>
            <div style={{ display: "flex", width: "100%", height: 46, borderRadius: 14, background: "rgba(255,255,255,0.12)" }}>
              <div style={{ display: "flex", width: `${Math.max(2, Math.round((it.value / max) * 100 * p))}%`, height: 46, borderRadius: 14, background: top ? accent : "rgba(255,255,255,0.85)" }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function VersusView({ g, accent, t }: { g: Extract<Graphic, { type: "versus" }>; accent: string; t: number }) {
  const side = (s: { label: string; value: string }, from: number, hot: boolean, p: number) => (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
        width: 340,
        height: 420,
        borderRadius: 36,
        background: hot ? accent : "rgba(255,255,255,0.12)",
        border: hot ? "none" : "3px solid rgba(255,255,255,0.35)",
        color: hot ? "#111111" : "#ffffff",
        opacity: p,
        transform: `translateX(${Math.round(from * (1 - p))}px)`,
      }}
    >
      <div style={{ display: "flex", fontSize: s.value.length <= 3 ? 110 : s.value.length <= 5 ? 88 : 66, fontWeight: 800, lineHeight: 1, ...BOLD }}>{s.value}</div>
      <div style={{ display: "flex", textAlign: "center", justifyContent: "center", fontSize: 40, fontWeight: 800, padding: "0 20px", ...BOLD }}>{s.label}</div>
    </div>
  );
  const vs = ease((t - 0.45) / 0.4);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 56, width: "100%" }}>
      <Title text={g.title} accent={accent} t={t} />
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", position: "relative" }}>
        {side(g.left, -260, false, ease(t / 0.6))}
        {side(g.right, 260, true, ease((t - 0.15) / 0.6))}
        <div style={{ display: "flex", position: "absolute", left: 360, top: 150, width: 120, height: 120, borderRadius: 999, alignItems: "center", justifyContent: "center", background: "#111111", color: "#ffffff", fontSize: 46, fontWeight: 800, border: `5px solid ${accent}`, opacity: vs, transform: `scale(${(0.6 + 0.4 * vs).toFixed(3)})`, ...BOLD }}>
          VS
        </div>
      </div>
    </div>
  );
}

function TimelineView({ g, accent, t }: { g: Extract<Graphic, { type: "timeline" }>; accent: string; t: number }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 46, width: "100%" }}>
      <Title text={g.title} accent={accent} t={t} />
      <div style={{ display: "flex", flexDirection: "column", gap: 40, position: "relative", paddingLeft: 70 }}>
        <div style={{ display: "flex", position: "absolute", left: 21, top: 20, width: 8, height: `${Math.round(ease(t) * 92)}%`, borderRadius: 99, background: "rgba(255,255,255,0.35)" }} />
        {g.steps.map((s, k) => {
          const p = stagger(t, k, g.steps.length);
          const last = k === g.steps.length - 1;
          return (
            <div key={k} style={{ display: "flex", flexDirection: "column", gap: 6, position: "relative", opacity: p, transform: `translateX(${Math.round((1 - p) * 60)}px)` }}>
              <div style={{ display: "flex", position: "absolute", left: -66, top: 8, width: 42, height: 42, borderRadius: 99, background: last ? accent : "#ffffff", border: "6px solid rgba(0,0,0,0.35)" }} />
              <div style={{ display: "flex", fontSize: 38, fontWeight: 800, color: last ? accent : SOFT, ...BOLD }}>{s.when}</div>
              <div style={{ display: "flex", fontSize: 50, fontWeight: 800, color: "#ffffff", lineHeight: 1.12, ...BOLD }}>{s.what}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PointsView({ g, accent, t }: { g: Extract<Graphic, { type: "points" }>; accent: string; t: number }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 44, width: "100%" }}>
      <Title text={g.title} accent={accent} t={t} />
      {g.items.map((it, k) => {
        const p = stagger(t, k, g.items.length);
        return (
          <div key={k} style={{ display: "flex", alignItems: "center", gap: 30, padding: "26px 30px", borderRadius: 28, background: "rgba(255,255,255,0.1)", border: "2px solid rgba(255,255,255,0.22)", opacity: p, transform: `translateY(${Math.round((1 - p) * 40)}px)` }}>
            <div style={{ display: "flex", flexShrink: 0, width: 84, height: 84, borderRadius: 24, alignItems: "center", justifyContent: "center", background: accent, color: "#111111", fontSize: 50, fontWeight: 800, ...BOLD }}>{k + 1}</div>
            <div style={{ display: "flex", fontSize: 48, fontWeight: 800, color: "#ffffff", lineHeight: 1.15, ...BOLD }}>{it}</div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * One frame of the graphic at animation progress `t` (0..1), full size and opaque on the story's colours. It sits in
 * the upper part of the frame (about y 150 to 900) so the captions drawn over the video below it stay clear.
 */
export async function renderGraphicFrame(g: Graphic, t: number, category: NewsCategory, kit?: BrandKit): Promise<Uint8Array> {
  const st = CATEGORY_STYLE[category] ?? CATEGORY_STYLE.other;
  const accent = st.accent;
  const view =
    g.type === "number" ? <NumberView g={g} accent={accent} t={t} /> :
    g.type === "bars" ? <BarsView g={g} accent={accent} t={t} /> :
    g.type === "versus" ? <VersusView g={g} accent={accent} t={t} /> :
    g.type === "timeline" ? <TimelineView g={g} accent={accent} t={t} /> :
    <PointsView g={g} accent={accent} t={t} />;
  const drift = Math.round(t * 30);
  const res = new ImageResponse(
    (
      <div style={{ display: "flex", width: NEWS_W, height: NEWS_H, position: "relative", background: `linear-gradient(160deg, ${st.from} 0%, ${st.to} 100%)`, color: "#ffffff" }}>
        <div style={{ display: "flex", position: "absolute", top: -300 + drift, right: -260, width: 820, height: 820, borderRadius: 999, background: "rgba(255,255,255,0.07)" }} />
        <div style={{ display: "flex", position: "absolute", bottom: 300 - drift, left: -320, width: 700, height: 700, borderRadius: 999, background: "rgba(0,0,0,0.18)" }} />
        <div style={{ display: "flex", position: "absolute", top: 150, left: 80, width: NEWS_W - 240, height: 760, flexDirection: "column", justifyContent: "center" }}>{view}</div>
      </div>
    ),
    { width: NEWS_W, height: NEWS_H, fonts: await fonts(kit) },
  );
  return new Uint8Array(await res.arrayBuffer());
}
