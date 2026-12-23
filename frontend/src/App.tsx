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
  const [csrfToken, setCsrfToken] = useState("");
  const [view, setView] = useState("Command Center");
  const [tenantId, setTenantId] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  useEffect(() => {
    fetch("/api/v1/browser-session/me", { credentials: "same-origin" })
      .then((response) => response.ok ? response.json() : null)
      .then((data) => { setIdentity(data?.identity ?? null); setCsrfToken(data?.csrf_token ?? ""); })
      .catch(() => setIdentity(null));
  }, []);

  async function signOut() {
    const response = await fetch("/api/v1/browser-session/logout", {
      method: "POST", credentials: "same-origin",
    });
    if (response.ok) { setIdentity(null); setCsrfToken(""); }
  }

  async function registerProduct(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage("");
    const response = await fetch(`/api/v1/tenants/${encodeURIComponent(tenantId)}/workspaces/${encodeURIComponent(workspaceId)}/products`, {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID(), "X-CSRF-Token": csrfToken },
      body: JSON.stringify({ slug, name }),
    });
    const result = await response.json();
    setMessage(response.ok ? `Registered ${result.name}.` : `Registration failed: ${result.detail?.code ?? response.status}.`);
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark"><Sparkles size={18} /></span><span>AURA AI</span></div>
        <nav aria-label="Primary navigation">
          {modules.map(({ icon: Icon, label }) => (
            <button className={view === label ? "nav-item active" : "nav-item"} key={label} type="button" onClick={() => setView(label)}>
              <Icon size={18} /><span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="phase-card"><span>Roadmap progress</span><strong>6% verified</strong><div className="progress"><i /></div></div>
      </aside>
      <main>
        <header><div><p className="eyebrow">AUTONOMOUS MARKETING OS</p><h1>{view}</h1></div><div className="session-control">{identity ? <><span>{identity.display_name || identity.subject}</span><button type="button" onClick={signOut}>Sign out</button></> : <a href="/api/v1/browser-session/login">Sign in</a>}<span className="status"><i /> Foundation online</span></div></header>
        {view === "Products" ? <section className="product-panel"><h2>Register a product</h2><p>Enter the organization and workspace IDs provided by your administrator.</p>{identity ? <form onSubmit={registerProduct}><label>Organization ID<input required value={tenantId} onChange={(event) => setTenantId(event.target.value)} /></label><label>Workspace ID<input required value={workspaceId} onChange={(event) => setWorkspaceId(event.target.value)} /></label><label>Product slug<input required pattern="[a-z0-9]+(-[a-z0-9]+)*" value={slug} onChange={(event) => setSlug(event.target.value)} /></label><label>Product name<input required value={name} onChange={(event) => setName(event.target.value)} /></label><button type="submit">Register product</button></form> : <p>Sign in to register a product.</p>}{message && <p role="status">{message}</p>}</section> : <>
        <section className="hero">
          <div><span className="pill"><CircleCheck size={15} /> Policy-controlled foundation</span><h2>Build the engine before<br />starting the campaign.</h2><p>Product registration is available through the authenticated API. The browser session is being connected to product management; AI providers and publishing remain disabled.</p></div>
          <div className="orb" aria-hidden="true"><span>A</span></div>
        </section>
        <section className="grid" aria-label="Foundation status">
          <article><span>API</span><strong>FastAPI shell</strong><p>Liveness and dependency-aware readiness endpoints.</p></article>
          <article><span>DATA</span><strong>PostgreSQL + pgvector</strong><p>Isolated data foundation; migrations are the next implementation slice.</p></article>
          <article><span>CONTROL</span><strong>Fail closed</strong><p>No provider, publishing or paid route is enabled in this baseline.</p></article>
        </section>
        </>}
      </main>
    </div>
  );
}

