import type { ReactNode } from "react";
import { consoleLinks, site } from "../config";
import { statusLabels, type Status } from "../content";

const nav: [string, string][] = [
  ["/product", "Product"],
  ["/use-cases", "Use cases"],
  ["/pricing", "Pricing"],
  ["/self-hosting", "Self-hosting"],
  ["/docs", "Docs"],
  ["/security", "Security"],
  ["/faq", "FAQ"],
];

function Logo() {
  return (
    <a className="brand" href="/" aria-label={`${site.name} home`}>
      <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
        <rect width="32" height="32" rx="8" fill="currentColor" />
        <path d="M8 24 16 7l8 17h-4l-4-9-4 9z" fill="var(--bg)" />
      </svg>
      <span>{site.name}</span>
    </a>
  );
}

export function Layout({ path, children }: { path: string; children: ReactNode }) {
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="site-header">
        <div className="wrap header-row">
          <Logo />
          <nav aria-label="Main">
            <ul className="nav">
              {nav.map(([href, label]) => (
                <li key={href}>
                  <a href={href} aria-current={path === href ? "page" : undefined}>{label}</a>
                </li>
              ))}
            </ul>
          </nav>
          <div className="header-cta">
            <a className="btn" href={consoleLinks.login}>Log in</a>
            <a className="btn btn-primary" href={consoleLinks.register}>Get started</a>
          </div>
        </div>
      </header>
      <main id="main" tabIndex={-1}>{children}</main>
      <footer className="site-footer">
        <div className="wrap footer-grid">
          <div>
            <Logo />
            <p className="muted small">A marketing operating system that researches, writes, checks, publishes and measures. Self-hostable and open.</p>
          </div>
          <nav aria-label="Product">
            <h2 className="h3">Product</h2>
            <ul className="plain">
              <li><a href="/product">Features</a></li>
              <li><a href="/use-cases">Use cases</a></li>
              <li><a href="/pricing">Pricing</a></li>
              <li><a href="/changelog">Changelog</a></li>
            </ul>
          </nav>
          <nav aria-label="Resources">
            <h2 className="h3">Resources</h2>
            <ul className="plain">
              <li><a href="/self-hosting">Self-hosting</a></li>
              <li><a href="/docs">Documentation</a></li>
              <li><a href="/faq">FAQ</a></li>
              <li><a href="/status">Status</a></li>
              <li><a href="/contact">Contact</a></li>
            </ul>
          </nav>
          <nav aria-label="Legal">
            <h2 className="h3">Trust and legal</h2>
            <ul className="plain">
              <li><a href="/security">Security and privacy</a></li>
              <li><a href="/legal/terms">Terms</a></li>
              <li><a href="/legal/privacy">Privacy policy</a></li>
              <li><a href="/legal/acceptable-use">Acceptable use</a></li>
            </ul>
          </nav>
        </div>
      </footer>
    </>
  );
}

export function PageHeader({ title, lead }: { title: string; lead?: string }) {
  return (
    <section className="page-head">
      <div className="wrap">
        <h1>{title}</h1>
        {lead ? <p className="lead">{lead}</p> : null}
      </div>
    </section>
  );
}

export function Section({ title, children, id }: { title?: string; children: ReactNode; id?: string }) {
  return (
    <section className="section" aria-labelledby={id ? `${id}-h` : undefined}>
      <div className="wrap">
        {title ? <h2 id={id ? `${id}-h` : undefined}>{title}</h2> : null}
        {children}
      </div>
    </section>
  );
}

export function StatusBadge({ status }: { status: Status }) {
  const s = statusLabels[status];
  return <span className={`badge badge-${status}`} title={s.help}>{s.label}</span>;
}

export function TemplateNotice() {
  return (
    <p className="notice" role="note">
      <strong>Template, not legal advice.</strong> This document is a starting template and has not been reviewed by a lawyer. Replace every placeholder in double braces and obtain legal review before publishing or relying on it.
    </p>
  );
}

export function ExternalOrText({ href, children }: { href: string; children: ReactNode }) {
  return href ? <a href={href} rel="noopener noreferrer">{children}</a> : <span className="muted">{children} (link not configured)</span>;
}
