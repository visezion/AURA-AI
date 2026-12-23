/** Dependency-free, accessible charts: every graphic has a text equivalent (visible numbers or a data table). */

export type BarDatum = { label: string; value: number };

export function BarList({ data, caption, unit = "" }: { data: BarDatum[]; caption: string; unit?: string }) {
  const max = Math.max(1, ...data.map((d) => d.value));
  return (
    <ul className="barlist" aria-label={caption}>
      {data.map((d) => (
        <li key={d.label}>
          <span className="barlist-label" title={d.label}>{d.label}</span>
          <span className="barlist-track" aria-hidden="true"><span className="barlist-fill" style={{ width: `${(d.value / max) * 100}%` }} /></span>
          <span className="barlist-value num">{d.value.toLocaleString()}{unit}</span>
        </li>
      ))}
    </ul>
  );
}

export type SeriesPoint = { label: string; value: number };

/** Vertical bars as SVG with a text summary and a collapsible data table. */
export function BarSeries({ points, title, valueLabel }: { points: SeriesPoint[]; title: string; valueLabel: string }) {
  const max = Math.max(1, ...points.map((p) => p.value));
  const total = points.reduce((sum, p) => sum + p.value, 0);
  const width = 600;
  const height = 120;
  const gap = 2;
  const barWidth = points.length ? Math.max(1, (width - gap * (points.length - 1)) / points.length) : 0;
  const peak = points.reduce<SeriesPoint | null>((best, p) => (!best || p.value > best.value ? p : best), null);
  const summary = `${title}: ${total.toLocaleString()} ${valueLabel} over ${points.length} days${peak && peak.value > 0 ? `, peak ${peak.value.toLocaleString()} on ${peak.label}` : ""}.`;
  return (
    <figure className="barseries">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={summary} preserveAspectRatio="none">
        {points.map((p, i) => {
          const h = p.value === 0 ? 1 : Math.max(2, (p.value / max) * (height - 4));
          return <rect key={p.label} x={i * (barWidth + gap)} y={height - h} width={barWidth} height={h} className={p.value === 0 ? "bar-zero" : "bar"}><title>{`${p.label}: ${p.value}`}</title></rect>;
        })}
      </svg>
      <figcaption className="small muted">{summary}</figcaption>
      <details>
        <summary className="small">Show data table</summary>
        <div className="table-wrap">
          <table>
            <caption className="sr-only">{title}</caption>
            <thead><tr><th>Day</th><th className="num">{valueLabel}</th></tr></thead>
            <tbody>{points.map((p) => <tr key={p.label}><td>{p.label}</td><td className="num">{p.value.toLocaleString()}</td></tr>)}</tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

export function UsageBar({ label, used, limit, unlimited, unit }: { label: string; used: number; limit: number | null; unlimited: boolean; unit?: string }) {
  const ratio = unlimited || !limit ? 0 : Math.min(1, used / limit);
  const tone = ratio >= 1 ? "full" : ratio >= 0.8 ? "warn" : "ok";
  const text = unlimited ? `${used.toLocaleString()} used, unlimited` : `${used.toLocaleString()} of ${(limit ?? 0).toLocaleString()}${unit ? ` ${unit}` : ""}`;
  return (
    <div className="usage">
      <div className="usage-head"><span>{label}</span><span className="small muted">{text}</span></div>
      {unlimited ? null : (
        <div className={`usage-track usage-${tone}`} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={limit ?? 0} aria-valuenow={Math.min(used, limit ?? 0)} aria-valuetext={text}>
          <span style={{ width: `${ratio * 100}%` }} />
        </div>
      )}
    </div>
  );
}
