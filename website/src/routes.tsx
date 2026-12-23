import type { ComponentType } from "react";
import { AcceptableUse, Privacy, Terms } from "./pages/legal";
import { Changelog, Contact, Docs, Faq, Home, NotFound, Pricing, Product, Security, SelfHosting, Status, UseCases } from "./pages/main";

export interface Route {
  path: string;
  title: string;
  description: string;
  component: ComponentType;
  priority: number;
  jsonLd?: ("organization" | "software" | "faq")[];
}

export const routes: Route[] = [
  { path: "/", title: "AURA AI: an honest, self-hostable AI marketing operating system", description: "Research, write, check, publish and measure organic marketing with specialized agents. No paid ads, local models by default, consent-based email.", component: Home, priority: 1, jsonLd: ["organization", "software"] },
  { path: "/product", title: "Product and feature status", description: "Every AURA AI module with an honest status label: verified, implemented or planned.", component: Product, priority: 0.9 },
  { path: "/use-cases", title: "Use cases for developers, maintainers, SaaS teams and agencies", description: "How indie developers, open-source maintainers, small SaaS teams and agencies use AURA AI for grounded, approved marketing.", component: UseCases, priority: 0.7 },
  { path: "/pricing", title: "Pricing", description: "Self-hosting is free and open. See the enforced limits of the community plan and hosted plans.", component: Pricing, priority: 0.9 },
  { path: "/self-hosting", title: "Self-hosting with Docker Compose", description: "Run AURA AI on your own infrastructure with Docker Compose, PostgreSQL, Valkey and optional local models.", component: SelfHosting, priority: 0.8 },
  { path: "/docs", title: "Documentation", description: "Architecture, tenancy, identity, billing, AI gateway and publishing documentation for AURA AI.", component: Docs, priority: 0.7 },
  { path: "/faq", title: "Frequently asked questions", description: "Answers about AURA AI: paid ads, AI costs, channels, consent-based email, security and self-hosting.", component: Faq, priority: 0.7, jsonLd: ["faq"] },
  { path: "/security", title: "Security and privacy", description: "Tenant isolation, row-level security, encrypted credentials, no card storage, consent and cookieless analytics. No certification claims.", component: Security, priority: 0.8 },
  { path: "/changelog", title: "Changelog", description: "What changed in AURA AI, rendered from the project changelog.", component: Changelog, priority: 0.5 },
  { path: "/status", title: "Status", description: "Service status for AURA AI.", component: Status, priority: 0.3 },
  { path: "/contact", title: "Contact", description: "Contact the AURA AI team about support, security or partnerships.", component: Contact, priority: 0.5 },
  { path: "/legal/terms", title: "Terms of Service (template)", description: "Template terms of service for AURA AI. Requires legal review.", component: Terms, priority: 0.2 },
  { path: "/legal/privacy", title: "Privacy Policy (template)", description: "Template privacy policy for AURA AI. Requires legal review.", component: Privacy, priority: 0.2 },
  { path: "/legal/acceptable-use", title: "Acceptable Use Policy (template)", description: "Template acceptable use policy for AURA AI. Requires legal review.", component: AcceptableUse, priority: 0.2 },
];

export const notFoundRoute: Route = {
  path: "/404",
  title: "Page not found",
  description: "The page you requested does not exist.",
  component: NotFound,
  priority: 0,
};

export function normalize(path: string): string {
  const p = path.split(/[?#]/)[0].replace(/\/index\.html$/, "/").replace(/(.)\/+$/, "$1");
  return p || "/";
}

export function resolve(path: string): Route {
  const p = normalize(path);
  return routes.find((r) => r.path === p) ?? notFoundRoute;
}
