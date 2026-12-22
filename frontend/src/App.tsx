import { Activity, Bot, Boxes, CircleCheck, Gauge, Sparkles } from "lucide-react";

const modules = [
  { icon: Gauge, label: "Command Center", active: true },
  { icon: Bot, label: "AI Agents" },
  { icon: Boxes, label: "Products" },
  { icon: Activity, label: "System Health" },
];

export function App() {
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark"><Sparkles size={18} /></span><span>AURA AI</span></div>
        <nav aria-label="Primary navigation">
          {modules.map(({ icon: Icon, label, active }) => (
            <button className={active ? "nav-item active" : "nav-item"} key={label} type="button">
              <Icon size={18} /><span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="phase-card"><span>Foundation phase</span><strong>0% verified</strong><div className="progress"><i /></div></div>
      </aside>
      <main>
        <header><div><p className="eyebrow">AUTONOMOUS MARKETING OS</p><h1>Command Center</h1></div><span className="status"><i /> Foundation online</span></header>
        <section className="hero">
          <div><span className="pill"><CircleCheck size={15} /> Policy-controlled foundation</span><h2>Build the engine before<br />starting the campaign.</h2><p>The operator shell is ready. Product workflows, AI providers and publishing remain disabled until their security gates are implemented and verified.</p></div>
          <div className="orb" aria-hidden="true"><span>A</span></div>
        </section>
        <section className="grid" aria-label="Foundation status">
          <article><span>API</span><strong>FastAPI shell</strong><p>Liveness and dependency-aware readiness endpoints.</p></article>
          <article><span>DATA</span><strong>PostgreSQL + pgvector</strong><p>Isolated data foundation; migrations are the next implementation slice.</p></article>
          <article><span>CONTROL</span><strong>Fail closed</strong><p>No provider, publishing or paid route is enabled in this baseline.</p></article>
        </section>
      </main>
    </div>
  );
}

