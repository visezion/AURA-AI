import { ImageResponse } from "next/og";
import { readableOn, resolveBrand, type Brand, type ResolvedBrand } from "./brand";
import { family, ffam, renderFonts, type BrandKit } from "./kit";
import { ASPECTS, Arrow, BrandMark, Check, withAlpha, type AspectKey } from "./og";

/**
 * Ad scenes for short product videos. Each scene has its own layout in the product's colours, logo, typefaces and
 * site image, and is drawn twice ("a": headline only, "b": headline and caption) so text builds in on screen.
 */
export const SCENE_KINDS = ["hook", "problem", "solution", "feature", "cta"] as const;
export type SceneKind = (typeof SCENE_KINDS)[number];
export type Scene = { kind: SceneKind; headline: string; caption: string };

export type SceneFrame = {
  scene: Scene;
  step: "a" | "b";
  index: number;
  total: number;
  aspect: AspectKey;
  productName: string;
  brand: Brand | null | undefined;
  kit?: BrandKit;
};

/** Blends two hex colours (t = share of `b`). */
export function mix(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const ch = (shift: number) => Math.round(((pa >> shift) & 255) * (1 - t) + ((pb >> shift) & 255) * t).toString(16).padStart(2, "0");
  return `#${ch(16)}${ch(8)}${ch(0)}`;
}

const clip = (s: string, n: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

function Progress({ index, total, color, track, u }: { index: number; total: number; color: string; track: string; u: number }) {
  return (
    <div style={{ display: "flex", gap: Math.round(8 * u), width: "100%" }}>
      {Array.from({ length: total }, (_, i) => (
        <div key={i} style={{ display: "flex", flexGrow: 1, height: Math.round(6 * u), borderRadius: 99, background: i <= index ? color : track }} />
      ))}
    </div>
  );
}

function Hero({ kit, w, h, radius, border }: { kit: BrandKit; w: number; h: number; radius: number; border?: string }) {
  return (
    <div style={{ display: "flex", width: w, height: h, borderRadius: radius, overflow: "hidden", border: border ? `${Math.max(2, Math.round(radius / 6))}px solid ${border}` : undefined }}>
      {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text */}
      <img src={kit.hero!.src} width={w} height={h} style={{ objectFit: "cover", width: w, height: h }} />
    </div>
  );
}

function sceneBody(f: SceneFrame, b: ResolvedBrand, dims: { W: number; H: number; u: number; portrait: boolean }) {
  const { scene, step, kit } = f;
  const { W, H, u, portrait } = dims;
  const heading = family(kit?.heading);
  const showCaption = step === "b";
  const headline = clip(scene.headline, 70);
  const caption = clip(scene.caption, 140);
  const hSize = (base: number) => Math.round(base * u * (headline.length > 42 ? 0.72 : headline.length > 26 ? 0.86 : 1));
  const onPrimary = b.onPrimary;

  if (scene.kind === "hook") {
    const text = kit?.hero ? readableOn(b.background) : b.text;
    return {
      background: b.background,
      fg: text,
      layer: kit?.hero ? (
        <div style={{ display: "flex", position: "absolute", left: 0, top: 0, width: W, height: H }}>
          {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text */}
          <img src={kit.hero.src} width={W} height={H} style={{ objectFit: "cover", width: W, height: H }} />
          <div style={{ display: "flex", position: "absolute", left: 0, top: 0, width: W, height: H, background: `linear-gradient(180deg, ${withAlpha(b.background, 0.15)} 0%, ${withAlpha(b.background, 0.75)} 50%, ${withAlpha(b.background, 0.96)} 100%)` }} />
        </div>
      ) : null,
      main: (
        <div style={{ display: "flex", flexDirection: "column", justifyContent: "flex-end", flexGrow: 1, gap: Math.round(22 * u) }}>
          <div style={{ display: "flex", width: Math.round(120 * u), height: Math.round(10 * u), borderRadius: 99, background: b.primary }} />
          <div style={{ display: "flex", fontSize: hSize(portrait ? 96 : 84), fontWeight: 800, lineHeight: 1.02, color: text, ...(heading ? { fontFamily: heading } : {}) }}>{headline}</div>
          <div style={{ display: "flex", fontSize: Math.round(34 * u), lineHeight: 1.3, color: text, opacity: showCaption ? 0.9 : 0 }}>{caption}</div>
        </div>
      ),
    };
  }

  if (scene.kind === "problem") {
    return {
      background: b.background,
      fg: b.text,
      layer: null,
      main: (
        <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", flexGrow: 1 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: Math.round(18 * u), borderLeft: `${Math.round(10 * u)}px solid ${b.primary}`, paddingLeft: Math.round(32 * u) }}>
            <div style={{ display: "flex", fontSize: hSize(portrait ? 76 : 66), fontWeight: 800, lineHeight: 1.08, color: b.text, ...(heading ? { fontFamily: heading } : {}) }}>{headline}</div>
            <div style={{ display: "flex", fontSize: Math.round(32 * u), lineHeight: 1.35, color: b.text, opacity: showCaption ? 0.82 : 0 }}>{caption}</div>
          </div>
        </div>
      ),
    };
  }

  if (scene.kind === "solution") {
    const text = (
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", gap: Math.round(16 * u), flexGrow: portrait ? 0 : 1, flexBasis: portrait ? "auto" : 0 }}>
        <div style={{ display: "flex", fontSize: hSize(portrait ? 72 : 58), fontWeight: 800, lineHeight: 1.08, color: b.text, ...(heading ? { fontFamily: heading } : {}) }}>{headline}</div>
        <div style={{ display: "flex", fontSize: Math.round(30 * u), lineHeight: 1.35, color: b.text, opacity: showCaption ? 0.85 : 0 }}>{caption}</div>
      </div>
    );
    const visualW = portrait ? Math.round(W - 2 * 64 * u) : Math.round(W * 0.44);
    const visualH = portrait ? Math.round(visualW * 0.62) : Math.round(H * 0.56);
    const visual = kit?.hero ? (
      <Hero kit={kit} w={visualW} h={visualH} radius={Math.round(22 * u)} border={b.primary} />
    ) : (
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: visualW, height: visualH, borderRadius: Math.round(22 * u), background: b.primary }}>
        <BrandMark name={f.productName} b={{ ...b, text: onPrimary, primary: b.background, onPrimary: b.text }} kit={kit} size={Math.round(46 * u)} />
      </div>
    );
    return {
      background: b.background,
      fg: b.text,
      layer: null,
      main: (
        <div style={{ display: "flex", flexDirection: portrait ? "column" : "row", alignItems: portrait ? "flex-start" : "center", justifyContent: "center", flexGrow: 1, gap: Math.round(44 * u) }}>
          {portrait ? visual : text}
          {portrait ? text : visual}
        </div>
      ),
    };
  }

  if (scene.kind === "feature") {
    // Back-to-back feature scenes alternate between the brand colour and the background, so the video keeps its rhythm.
    if (f.index % 2 === 1) {
      return {
        background: b.background,
        fg: b.text,
        layer: null,
        main: (
          <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", flexGrow: 1, gap: Math.round(22 * u) }}>
            <div
              style={{ display: "flex", alignItems: "center", justifyContent: "center", width: Math.round(84 * u), height: Math.round(84 * u), borderRadius: 999, background: b.primary, color: onPrimary, fontSize: Math.round(48 * u), fontWeight: 800 }}
            >
              <Check size={Math.round(48 * u)} color={onPrimary} />
            </div>
            <div style={{ display: "flex", fontSize: hSize(portrait ? 78 : 66), fontWeight: 800, lineHeight: 1.06, color: b.text, ...(heading ? { fontFamily: heading } : {}) }}>{headline}</div>
            <div style={{ display: "flex", fontSize: Math.round(32 * u), lineHeight: 1.35, color: b.text, opacity: showCaption ? 0.85 : 0 }}>{caption}</div>
          </div>
        ),
      };
    }
    return {
      background: b.primary,
      fg: onPrimary,
      layer: null,
      main: (
        <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", flexGrow: 1, gap: Math.round(22 * u) }}>
          <div
            style={{ display: "flex", alignItems: "center", justifyContent: "center", width: Math.round(84 * u), height: Math.round(84 * u), borderRadius: 999, background: b.background, color: b.primary, fontSize: Math.round(48 * u), fontWeight: 800 }}
          >
            <Check size={Math.round(48 * u)} color={b.primary} />
          </div>
          <div style={{ display: "flex", fontSize: hSize(portrait ? 78 : 66), fontWeight: 800, lineHeight: 1.06, color: onPrimary, ...(heading ? { fontFamily: heading } : {}) }}>{headline}</div>
          <div style={{ display: "flex", fontSize: Math.round(32 * u), lineHeight: 1.35, color: onPrimary, opacity: showCaption ? 0.9 : 0 }}>{caption}</div>
        </div>
      ),
    };
  }

  // cta
  return {
    background: `linear-gradient(135deg, ${b.primary} 0%, ${b.primary} 45%, ${mix(b.primary, readableOn(b.primary) === "#ffffff" ? "#000000" : "#ffffff", 0.16)} 100%)`,
    fg: onPrimary,
    layer: null,
    main: (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", flexGrow: 1, gap: Math.round(26 * u), textAlign: "center" }}>
        {kit?.logo ? (
          // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
          <img
            src={kit.logo.src}
            height={Math.round(130 * u)}
            width={Math.round(Math.min(130 * u * 4, (kit.logo.width / Math.max(1, kit.logo.height)) * 130 * u))}
            style={{ objectFit: "contain", borderRadius: Math.round(24 * u) }}
          />
        ) : (
          <div style={{ display: "flex", fontSize: Math.round(64 * u), fontWeight: 800, color: onPrimary, ...(heading ? { fontFamily: heading } : {}) }}>{clip(f.productName, 30)}</div>
        )}
        <div style={{ display: "flex", fontSize: hSize(portrait ? 78 : 64), fontWeight: 800, lineHeight: 1.06, color: onPrimary, ...(heading ? { fontFamily: heading } : {}), justifyContent: "center" }}>{headline}</div>
        <div style={{ display: "flex", fontSize: Math.round(30 * u), lineHeight: 1.35, color: onPrimary, opacity: showCaption ? 0.92 : 0, justifyContent: "center" }}>{caption}</div>
        {kit?.host ? (
          <div
            style={{ display: "flex", alignItems: "center", gap: Math.round(12 * u), padding: `${Math.round(16 * u)}px ${Math.round(34 * u)}px`, borderRadius: 999, background: b.background, color: b.text, fontSize: Math.round(34 * u), fontWeight: 800, opacity: showCaption ? 1 : 0 }}
          >
            {kit.host}
            <Arrow size={Math.round(32 * u)} color={b.text} />
          </div>
        ) : null}
      </div>
    ),
  };
}

/** One frame of an ad video as an ImageResponse (PNG). */
export async function renderSceneFrame(f: SceneFrame): Promise<Uint8Array> {
  const { width: W, height: H } = ASPECTS[f.aspect];
  const portrait = H > W;
  const u = Math.min(W, H) / 720;
  const b = resolveBrand(f.brand);
  const body = sceneBody(f, b, { W, H, u, portrait });
  const pad = Math.round((portrait ? 60 : 56) * u);
  const showMark = f.scene.kind !== "cta";
  const res = new ImageResponse(
    (
      <div style={{ display: "flex", flexDirection: "column", width: W, height: H, background: body.background, position: "relative", ...ffam(f.kit?.body) }}>
        {body.layer}
        <div style={{ display: "flex", flexDirection: "column", width: W, height: H, padding: pad, gap: Math.round(24 * u), position: "relative" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", height: Math.round(64 * u) }}>
            {showMark ? <BrandMark name={f.productName} b={{ ...b, text: body.fg }} kit={f.kit} size={Math.round(28 * u)} /> : <div style={{ display: "flex" }} />}
            {showMark && f.kit?.host ? <div style={{ display: "flex", fontSize: Math.round(22 * u), fontWeight: 700, color: body.fg, opacity: 0.8 }}>{f.kit.host}</div> : null}
          </div>
          {body.main}
          <Progress index={f.index} total={f.total} color={body.background === b.primary || f.scene.kind === "cta" ? body.fg : b.primary} track={withAlpha(body.fg.startsWith("#") ? body.fg : "#888888", 0.22)} u={u} />
        </div>
      </div>
    ),
    { width: W, height: H, fonts: await renderFonts(f.kit) },
  );
  return new Uint8Array(await res.arrayBuffer());
}
