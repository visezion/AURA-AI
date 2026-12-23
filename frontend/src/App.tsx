import { Activity, Bot, Boxes, CircleCheck, Gauge, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";

const modules = [
  { icon: Gauge, label: "Command Center", active: true },
  { icon: Bot, label: "AI Agents" },
  { icon: Boxes, label: "Products" },
  { icon: Activity, label: "System Health" },
];

export function App() {
  const [identity, setIdentity] = useState<{ display_name: string | null; subject: string } | null>(null);
  useEffect(() => {
    fetch("/api/v1/browser-session/me", { credentials: "same-origin" })
      .then((response) => response.ok ? response.json() : null)
      .then(setIdentity)
      .catch(() => setIdentity(null));
  }, []);

  async function signOut() {
    const response = await fetch("/api/v1/browser-session/logout", {
      method: "POST", credentials: "same-origin",
    });
    if (response.ok) setIdentity(null);
  }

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
        <header><div><p className="eyebrow">AUTONOMOUS MARKETING OS</p><h1>Command Center</h1></div><div className="session-control">{identity ? <><span>{identity.display_name || identity.subject}</span><button type="button" onClick={signOut}>Sign out</button></> : <a href="/api/v1/browser-session/login">Sign in</a>}<span className="status"><i /> Foundation online</span></div></header>
        <section className="hero">
          <div><span className="pill"><CircleCheck size={15} /> Policy-controlled foundation</span><h2>Build the engine before<br />starting the campaign.</h2><p>Product registration is available through the authenticated API. The browser session is being connected to product management; AI providers and publishing remain disabled.</p></div>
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

