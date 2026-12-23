import { steps } from "../content";

/** Decorative SVG of the six-stage loop. The same information is available as the list below it. */
export function PipelineIllustration() {
  const w = 120;
  return (
    <svg className="illus" viewBox={`0 0 ${w * 6} 110`} role="img" aria-label="The loop: research, create, QA and approve, publish, measure, improve">
      {steps.map((s, i) => (
        <g key={s.name} transform={`translate(${i * w + 10},20)`}>
          <rect width="100" height="56" rx="12" fill="var(--surface)" stroke="var(--accent)" strokeWidth="2" />
          <text x="50" y="25" textAnchor="middle" fontSize="11" fill="var(--muted)">{i + 1}</text>
          <text x="50" y="44" textAnchor="middle" fontSize="12" fontWeight="700" fill="var(--text)">{s.name.length > 9 ? s.name.split(" ")[0] : s.name}</text>
          {i < steps.length - 1 ? <path d="M102 28h16m-5-5 5 5-5 5" fill="none" stroke="var(--accent)" strokeWidth="2" /> : null}
        </g>
      ))}
      <path d="M60 86v14h600V86" fill="none" stroke="var(--accent)" strokeWidth="2" strokeDasharray="5 5" />
    </svg>
  );
}

export function Steps() {
  return (
    <ol className="steps">
      {steps.map((s) => (
        <li key={s.name}>
          <h3>{s.name}</h3>
          <p className="muted">{s.text}</p>
        </li>
      ))}
    </ol>
  );
}
