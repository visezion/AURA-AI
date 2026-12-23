import { consoleLinks, repoDoc, site } from "../config";
import { faqs, featureGroups, principles, statusLabels, useCases } from "../content";
import { ExternalOrText, PageHeader, Section, StatusBadge } from "../components/Layout";
import { Newsletter } from "../components/Newsletter";
import { PipelineIllustration, Steps } from "../components/Pipeline";
import plansData from "../generated/plans.json";
import changelog from "../generated/changelog.json";

export function Home() {
  return (
    <>
      <section className="hero">
        <div className="wrap">
          <p className="eyebrow">Open, self-hostable, multi-tenant</p>
          <h1>An autonomous marketing department that stays honest</h1>
          <p className="lead">
            AURA AI researches your market, writes content grounded in your own sources, checks it, gets it approved, publishes through official APIs and measures what happened. No paid ads. Local models by default. Consent-based email.
          </p>
          <div className="actions">
            <a className="btn btn-primary btn-lg" href={consoleLinks.register}>Get started</a>
            <a className="btn btn-lg" href="/self-hosting">Self-host it free</a>
          </div>
          <p className="hint">Some modules are still being verified. See the <a href="/product">honest status of every feature</a>.</p>
        </div>
      </section>
      <Section title="How it works" id="how">
        <PipelineIllustration />
        <Steps />
      </Section>
      <Section title="Principles we build on" id="trust">
        <div className="grid">
          {principles.map((p) => (
            <article className="card" key={p.title}>
              <h3>{p.title}</h3>
              <p className="muted">{p.text}</p>
            </article>
          ))}
        </div>
        <p><a href="/security">Read how data isolation, encryption and privacy work</a></p>
      </Section>
      <section className="section alt">
        <div className="wrap cta">
          <h2>Start small, keep control</h2>
          <p className="muted">Run it on your own machine with Docker Compose, or sign in to a hosted console if your operator provides one.</p>
          <div className="actions">
            <a className="btn btn-primary" href={consoleLinks.register}>Create an account</a>
            <a className="btn" href="/pricing">See pricing</a>
          </div>
        </div>
      </section>
      <Newsletter />
    </>
  );
}

export function Product() {
  return (
    <>
      <PageHeader title="Product" lead="Everything AURA does, grouped by module, with an honest status next to each capability." />
      <Section>
        <div className="legend" role="note">
          <strong>Status labels</strong>
          <ul className="plain">
            {Object.values(statusLabels).map((s) => (<li key={s.label}><span className="badge">{s.label}</span> {s.help}</li>))}
          </ul>
          <p className="small muted">No marketing agent output has been published at scale yet. Treat anything not marked Verified as pre-release.</p>
        </div>
        {featureGroups.map((g, i) => (
          <div key={g.module} className="group" role="group" aria-labelledby={`g${i}`}>
            <h2 id={`g${i}`}>{g.module}</h2>
            <p className="muted">{g.blurb}</p>
            <div className="grid">
              {g.items.map((f) => (
                <article className="card" key={f.name}>
                  <StatusBadge status={f.status} />
                  <h3>{f.name}</h3>
                  <p className="muted">{f.text}</p>
                </article>
              ))}
            </div>
          </div>
        ))}
      </Section>
    </>
  );
}

export function UseCases() {
  return (
    <>
      <PageHeader title="Use cases" lead="Built for people who need marketing to happen without a marketing department." />
      <Section>
        <div className="grid">
          {useCases.map((u) => (
            <article className="card" key={u.who}>
              <h2 className="h3">{u.who}</h2>
              <p><strong>The problem.</strong> {u.pains}</p>
              <p><strong>With AURA.</strong> {u.how}</p>
              <p className="muted">{u.fit}</p>
            </article>
          ))}
        </div>
      </Section>
    </>
  );
}

function fmt(n: number, unit: string) {
  if (unit === "byte") {
    const gib = n / 1024 ** 3;
    return gib >= 1 ? `${+gib.toFixed(1)} GiB` : `${Math.round(n / 1024 ** 2)} MiB`;
  }
  return n.toLocaleString("en-US");
}

function money(amount: number | null, currency: string) {
  if (amount === null) return "Contact us";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(amount / 100);
}

export function Pricing() {
  const { plans, source } = plansData as unknown as {
    source: string;
    plans: { code: string; name: string; prices: { interval: string; currency: string; unit_amount: number | null }[]; entitlements: { key: string; unit: string; description: string; enabled: boolean; limit: number | null; unlimited: boolean }[] }[];
  };
  return (
    <>
      <PageHeader title="Pricing" lead="Self-hosting is free and open. Hosted plans show the limits that are actually enforced." />
      <Section>
        <div className="grid">
          <article className="card">
            <h2 className="h3">Self-hosted</h2>
            <p className="price">Free</p>
            <p className="muted">Run AURA on your own infrastructure with Docker Compose. You provide hosting and any AI provider you choose; local models need no subscription.</p>
            <a className="btn" href="/self-hosting">Self-hosting guide</a>
          </article>
          {plans.map((p) => (
            <article className="card" key={p.code}>
              <h2 className="h3">{p.name}</h2>
              <p className="price">
                {p.prices.length === 0 ? "No charge" : p.prices.map((x) => `${money(x.unit_amount, x.currency)} / ${x.interval}`).join(" or ")}
              </p>
              <ul className="plain limits">
                {p.entitlements.filter((e) => e.enabled).map((e) => (
                  <li key={e.key}>
                    <span>{e.description}</span>
                    <strong>{e.unlimited || e.limit === null ? "Unlimited" : fmt(e.limit, e.unit)}</strong>
                  </li>
                ))}
              </ul>
              <a className="btn btn-primary" href={consoleLinks.register}>Get started</a>
            </article>
          ))}
        </div>
        <p className="small muted">
          {source === "api" ? "Plans were read from the live billing API when this site was built." : "These limits mirror the default community plan in the repository. Hosted operators may configure different plans and prices."} Strict zero-cost mode is available regardless of plan.
        </p>
      </Section>
    </>
  );
}

export function SelfHosting() {
  return (
    <>
      <PageHeader title="Self-hosting" lead="Run the whole stack yourself. Same code, same tenant isolation." />
      <Section>
        <h2>Quick start</h2>
        <ol>
          <li>Copy <code>.env.example</code> to <code>.env</code> and replace every development credential. Keep <code>POSTGRES_PASSWORD</code> and <code>POSTGRES_APP_PASSWORD</code> distinct.</li>
          <li>Start the stack.</li>
          <li>Open the console at <code>http://localhost:5173</code> and the API documentation at <code>http://localhost:8000/docs</code>.</li>
        </ol>
        <pre tabIndex={0}><code>{`cp .env.example .env
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build`}</code></pre>
        <p>Compose starts PostgreSQL with pgvector, Valkey, the API, background workers and the console. A one-shot service applies database migrations before the API starts, and the API connects with a restricted, non-owner database login.</p>
        <div className="notice" role="note">
          <strong>Be aware.</strong> The Compose topology has not yet been executed in the project's own CI, and the staging and production overlays are not production-ready: TLS, backup and restore, monitoring and live migration checks are still gates. Treat self-hosting as a preview and read <code>DEPLOYMENT.md</code> before exposing it.
        </div>
        <h2>Optional services</h2>
        <ul>
          <li>Ollama for local models (no per-request cost).</li>
          <li>SearXNG for self-hosted research search (Compose profile <code>search</code>).</li>
          <li>ClamAV upload scanning (profile <code>scanner</code>) and S3-compatible storage (profile <code>storage</code>).</li>
          <li>This marketing website (profile <code>website</code>).</li>
        </ul>
      </Section>
    </>
  );
}

const docList: [string, string, string][] = [
  ["README.md", "Overview and quick start", "Start here."],
  ["DEPLOYMENT.md", "Deployment", "Profiles, Compose overlays and known limits."],
  ["ARCHITECTURE.md", "Architecture", "The modular monolith and its boundaries."],
  ["TENANCY.md", "Tenancy", "Organization and workspace isolation."],
  ["IDENTITY.md", "Identity", "OIDC, sessions and roles."],
  ["BILLING.md", "Billing", "Plans, entitlements, metering and adapters."],
  ["SECURITY.md", "Security", "Controls and reporting."],
  ["API.md", "API", "Versioned REST conventions."],
  ["docs/AI_GATEWAY.md", "AI gateway", "Providers, routing and zero-cost mode."],
  ["docs/PUBLISHING.md", "Publishing", "Mastodon and Bluesky integrations."],
  ["docs/ANALYTICS.md", "Analytics", "aura.js and tracked links."],
  ["docs/EMAIL.md", "Email", "Double opt-in and suppression."],
  ["FEATURES.md", "Feature inventory", "The authoritative status of every feature."],
];

export function Docs() {
  const base = site.docsUrl || "";
  return (
    <>
      <PageHeader title="Documentation" lead="The documentation lives in the repository next to the code, so it changes with it." />
      <Section>
        {base ? <p><a className="btn btn-primary" href={base} rel="noopener noreferrer">Open the documentation</a></p> : null}
        {!site.repoUrl && !base ? <p className="notice" role="note">No repository or docs URL is configured for this build, so these entries are not linked. Set <code>VITE_REPO_URL</code> or <code>VITE_DOCS_URL</code>.</p> : null}
        <div className="grid">
          {docList.map(([file, title, text]) => (
            <article className="card" key={file}>
              <h2 className="h3"><ExternalOrText href={repoDoc(file)}>{title}</ExternalOrText></h2>
              <p className="muted">{text} <code>{file}</code></p>
            </article>
          ))}
        </div>
      </Section>
    </>
  );
}

export function Faq() {
  return (
    <>
      <PageHeader title="Frequently asked questions" />
      <Section>
        <div className="faq">
          {faqs.map((f) => (
            <details key={f.q}>
              <summary>{f.q}</summary>
              <p>{f.a}</p>
            </details>
          ))}
        </div>
      </Section>
    </>
  );
}

export function Security() {
  const items: [string, string][] = [
    ["Tenant isolation", "Organizations are the tenant boundary and workspaces the operational child. Every tenant-owned record carries its scope, and PostgreSQL row-level security is forced for the runtime role. Cross-tenant denial is tested for the verified modules, not only the happy path."],
    ["Access control", "OIDC identity with role-based authorization on every request and in background jobs. Platform operators have separate roles; support access to tenant data requires owner approval."],
    ["Encryption and secrets", "Channel credentials are stored encrypted and are never exposed to agents, logs or the browser. Sessions use hardened cookies. Transport encryption is provided by the reverse proxy you deploy."],
    ["Payments", "AURA does not store card data. Payment details are handled by the billing provider you configure."],
    ["Untrusted content", "Crawled pages and other external content are treated as data, never as instructions to an agent. Fetching is guarded against requests to private networks."],
    ["Consent", "Email uses double opt-in, records the consent text version, honours one-click unsubscribe and keeps an immutable suppression list. Lead records support export and erasure."],
    ["Cookieless analytics", "The optional aura.js script sets no cookies and stores data in your own deployment. This website loads it only if the operator configures it."],
    ["Auditability", "External actions are policy-checked, bounded, idempotent and recorded as audit events. A per-tenant emergency stop halts automation."],
  ];
  return (
    <>
      <PageHeader title="Security and privacy" lead="What is implemented today, stated plainly." />
      <Section>
        <div className="grid">
          {items.map(([t, x]) => (<article className="card" key={t}><h2 className="h3">{t}</h2><p className="muted">{x}</p></article>))}
        </div>
        <div className="notice" role="note">
          <strong>No certifications.</strong> AURA AI does not claim SOC 2, ISO 27001, GDPR certification or similar attestations. Some controls above are verified by recorded tests and others are implemented with verification in progress; see the <a href="/product">Product page</a>. Report a vulnerability through the contact on the <a href="/contact">Contact page</a>.
        </div>
      </Section>
    </>
  );
}

export function Changelog() {
  return (
    <>
      <PageHeader title="Changelog" lead="Rendered from the project's CHANGELOG at build time. No stable release has been published yet." />
      <Section>
        <div className="prose" dangerouslySetInnerHTML={{ __html: (changelog as { html: string }).html }} />
      </Section>
    </>
  );
}

export function Status() {
  return (
    <>
      <PageHeader title="Status" lead="Service status for the hosted console." />
      <Section>
        {site.statusUrl ? (
          <p><a className="btn btn-primary" href={site.statusUrl} rel="noopener noreferrer">Open the status page</a></p>
        ) : (
          <p className="notice" role="note">No status page is configured yet. Operators can set <code>VITE_STATUS_URL</code> at build time. Self-hosted installs expose <code>/api/v1/health/live</code> and <code>/api/v1/health/ready</code>.</p>
        )}
      </Section>
    </>
  );
}

export function Contact() {
  return (
    <>
      <PageHeader title="Contact" lead="Questions, security reports and support." />
      <Section>
        {site.contactEmail ? (
          <p>Email <a href={`mailto:${site.contactEmail}`}>{site.contactEmail}</a>.</p>
        ) : (
          <p className="notice" role="note">No contact address is configured for this build. Set <code>VITE_CONTACT_EMAIL</code>.</p>
        )}
        {site.repoUrl ? <p>Bugs and feature requests: <a href={`${site.repoUrl}/issues`} rel="noopener noreferrer">issue tracker</a>.</p> : null}
        <p className="muted">For security vulnerabilities, please do not post details publicly; ask for a private channel first.</p>
      </Section>
      <Newsletter />
    </>
  );
}

export function NotFound() {
  return (
    <>
      <PageHeader title="Page not found" lead="That page does not exist or has moved." />
      <Section>
        <p><a className="btn btn-primary" href="/">Back to the home page</a></p>
      </Section>
    </>
  );
}
