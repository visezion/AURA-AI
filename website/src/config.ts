// Central site configuration. Public build-time values only; no secrets.
const env = import.meta.env;
const trim = (v: string | undefined) => (v ?? "").trim().replace(/\/+$/, "");

export const site = {
  name: "AURA AI",
  tagline: "An autonomous AI marketing operating system you can self-host",
  url: trim(env.VITE_SITE_URL) || "https://aura.example.com",
  consoleUrl: trim(env.VITE_CONSOLE_URL) || "http://localhost:5173",
  statusUrl: trim(env.VITE_STATUS_URL),
  docsUrl: trim(env.VITE_DOCS_URL),
  repoUrl: trim(env.VITE_REPO_URL),
  contactEmail: trim(env.VITE_CONTACT_EMAIL),
  apiBase: trim(env.VITE_AURA_API_BASE),
  siteKey: trim(env.VITE_AURA_SITE_KEY),
  newsletterToken: trim(env.VITE_NEWSLETTER_FORM_TOKEN),
  consentVersion: trim(env.VITE_NEWSLETTER_CONSENT_VERSION) || "2026-12-v1",
};

/**
 * Legal template placeholders. Replace each value with real, reviewed details before publishing.
 * No company details are invented here on purpose.
 */
export const legal = {
  COMPANY_NAME: "{{COMPANY_NAME}}",
  COMPANY_ADDRESS: "{{COMPANY_ADDRESS}}",
  COMPANY_REGISTRATION: "{{COMPANY_REGISTRATION_NUMBER}}",
  GOVERNING_LAW: "{{GOVERNING_LAW_AND_JURISDICTION}}",
  PRIVACY_CONTACT: "{{PRIVACY_CONTACT_EMAIL}}",
  EFFECTIVE_DATE: "{{EFFECTIVE_DATE}}",
};

export const consoleLinks = {
  login: `${site.consoleUrl}/login`,
  register: `${site.consoleUrl}/register`,
};

export const repoDoc = (file: string) =>
  site.repoUrl ? `${site.repoUrl}/blob/main/${file}` : "";
