import type { ResolvedBrand } from "./brand";

/** XML-escapes text for SVG content and attributes. Strips control characters that are invalid in XML. */
export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const fmt = (n: number) => n.toLocaleString("en-US");

function frame(w: number, h: number, b: ResolvedBrand, title: string, body: string, footer: string): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title)}" font-family="${esc(b.fontStack)}">` +
    `<rect width="${w}" height="${h}" fill="${b.background}"/>` +
    `<rect width="12" height="${h}" fill="${b.primary}"/>` +
    `<text x="48" y="64" font-size="30" font-weight="700" fill="${b.text}">${esc(clip(title, 70))}</text>` +
    body +
    `<text x="48" y="${h - 24}" font-size="16" fill="${b.text}" opacity="0.8">${esc(clip(footer, 140))}</text>` +
    `</svg>`
  );
}

/** Bar chart of observed demand signals per keyword. These are counts AURA observed, never search volume. */
export function barChartSvg(rows: { label: string; value: number }[], brand: ResolvedBrand, opts: { title: string; productName: string }): string {
  const data = rows.filter((r) => Number.isFinite(r.value) && r.value > 0).slice(0, 10);
  if (!data.length) throw new Error("No observed signals to chart");
  const w = 1200;
  const rowH = 52;
  const top = 110;
  const h = top + data.length * rowH + 80;
  const max = Math.max(...data.map((d) => d.value));
  const labelW = 300;
  const barMax = w - labelW - 48 - 140;
  const body = data
    .map((d, i) => {
      const y = top + i * rowH;
      const bw = Math.max(4, Math.round((d.value / max) * barMax));
      return (
        `<text x="48" y="${y + 28}" font-size="20" fill="${brand.text}">${esc(clip(d.label, 28))}</text>` +
        `<rect x="${labelW}" y="${y + 6}" width="${bw}" height="32" rx="4" fill="${brand.primary}"/>` +
        `<text x="${labelW + bw + 12}" y="${y + 29}" font-size="20" font-weight="700" fill="${brand.text}">${fmt(d.value)}</text>`
      );
    })
    .join("");
  return frame(w, h, brand, opts.title, body, `${opts.productName} · Observed signals, not search volume. Counts of matching questions, views and mentions AURA collected.`);
}

/** Funnel from real stage counts (e.g. visits → signups → paid). Widths are proportional to counts. */
export function funnelSvg(stages: { label: string; count: number }[], brand: ResolvedBrand, opts: { title: string; productName: string; source: string }): string {
  const data = stages.filter((s) => Number.isFinite(s.count) && s.count >= 0).slice(0, 7);
  if (data.length < 2) throw new Error("A funnel needs at least two stages");
  if (!opts.source.trim()) throw new Error("A funnel needs a source for its numbers");
  const w = 1200;
  const stageH = 84;
  const top = 110;
  const h = top + data.length * stageH + 70;
  const max = Math.max(1, ...data.map((d) => d.count));
  const body = data
    .map((d, i) => {
      const bw = Math.max(260, Math.round((d.count / max) * (w - 160)));
      const x = Math.round((w - bw) / 2);
      const y = top + i * stageH;
      const pct = i > 0 && data[i - 1]!.count > 0 ? ` (${((d.count / data[i - 1]!.count) * 100).toFixed(1)}% of previous)` : "";
      return (
        `<rect x="${x}" y="${y}" width="${bw}" height="${stageH - 12}" rx="6" fill="${brand.primary}"/>` +
        `<text x="${w / 2}" y="${y + 34}" text-anchor="middle" font-size="22" font-weight="700" fill="${brand.onPrimary}">${esc(clip(d.label, 40))}</text>` +
        `<text x="${w / 2}" y="${y + 58}" text-anchor="middle" font-size="18" fill="${brand.onPrimary}">${fmt(d.count)}${esc(pct)}</text>`
      );
    })
    .join("");
  return frame(w, h, brand, opts.title, body, `${opts.productName} · Source: ${opts.source}`);
}

/** Left-to-right "how it works" flow from product steps. */
export function flowSvg(steps: string[], brand: ResolvedBrand, opts: { title: string; productName: string }): string {
  const data = steps.map((s) => s.trim()).filter(Boolean).slice(0, 5);
  if (data.length < 2) throw new Error("A flow diagram needs at least two steps");
  const w = 1200;
  const h = 420;
  const gap = 40;
  const bw = Math.floor((w - 96 - gap * (data.length - 1)) / data.length);
  const body = data
    .map((s, i) => {
      const x = 48 + i * (bw + gap);
      const words = clip(s, 90).split(/\s+/);
      const lines: string[] = [];
      let cur = "";
      const maxChars = Math.max(10, Math.floor(bw / 12));
      for (const wd of words) {
        if ((cur + " " + wd).trim().length > maxChars && cur) {
          lines.push(cur);
          cur = wd;
        } else cur = (cur + " " + wd).trim();
      }
      if (cur) lines.push(cur);
      const text = lines
        .slice(0, 5)
        .map((l, j) => `<text x="${x + 16}" y="${190 + j * 26}" font-size="20" fill="${brand.text}">${esc(l)}</text>`)
        .join("");
      const arrow = i < data.length - 1 ? `<path d="M${x + bw + 6} 215 l${gap - 12} 0 m-10 -8 l10 8 l-10 8" stroke="${brand.primary}" stroke-width="3" fill="none"/>` : "";
      return (
        `<rect x="${x}" y="110" width="${bw}" height="230" rx="10" fill="none" stroke="${brand.primary}" stroke-width="3"/>` +
        `<circle cx="${x + 36}" cy="146" r="18" fill="${brand.primary}"/>` +
        `<text x="${x + 36}" y="153" text-anchor="middle" font-size="20" font-weight="700" fill="${brand.onPrimary}">${i + 1}</text>` +
        text +
        arrow
      );
    })
    .join("");
  return frame(w, h, brand, opts.title, body, `${opts.productName} · How it works`);
}
