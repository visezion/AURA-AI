/**
 * Business contact rules. Only a role address on the organisation's own domain, a contact form or a
 * partner-program page may be used. Personal-looking addresses and free-mail domains are always rejected.
 */

export const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.uk", "yahoo.fr", "yahoo.de", "ymail.com", "hotmail.com", "hotmail.co.uk", "outlook.com", "live.com",
  "msn.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "pm.me", "gmx.com", "gmx.de", "gmx.net", "web.de", "mail.com",
  "yandex.com", "yandex.ru", "mail.ru", "zoho.com", "qq.com", "163.com", "126.com", "naver.com", "t-online.de", "orange.fr", "free.fr", "libero.it",
  "fastmail.com", "tutanota.com", "tuta.io", "hey.com",
]);

/** The only local parts accepted as a public business role address. */
export const ROLE_LOCALS = new Set([
  "info", "contact", "hello", "sales", "office", "partners", "support",
  // Press, partnership and developer desks: published for exactly this kind of approach.
  "press", "media", "news", "newsroom", "tips", "editor", "editorial", "editors", "partner", "partnerships", "business",
  "developers", "publishing", "submissions", "enquiries", "inquiries", "it", "helpdesk", "servicedesk",
]);

const MULTI_PART_SUFFIXES = new Set(["co.uk", "ac.uk", "org.uk", "gov.uk", "com.au", "edu.au", "org.au", "co.nz", "co.za", "com.br", "co.jp", "co.in", "ac.in"]);

/** Lower-cased host without "www." or null when the value is not an http(s) URL / host. */
export function hostOf(urlOrHost: string): string | null {
  const raw = urlOrHost.trim();
  if (!raw) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!/^https?:$/.test(u.protocol)) return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    return host.includes(".") ? host : null;
  } catch {
    return null;
  }
}

/** Origin (https://host) of a website value, or null. */
export function originOf(url: string): string | null {
  try {
    const u = new URL(/^https?:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`);
    return /^https?:$/.test(u.protocol) ? u.origin : null;
  } catch {
    return null;
  }
}

function isOwnDomain(emailDomain: string, siteHost: string): boolean {
  if (emailDomain === siteHost) return true;
  const related = (child: string, parent: string) => child.endsWith(`.${parent}`) && parent.split(".").length >= 2 && !MULTI_PART_SUFFIXES.has(parent);
  return related(siteHost, emailDomain) || related(emailDomain, siteHost);
}

export type EmailVerdict = { ok: true; address: string } | { ok: false; reason: string };

/** Accepts only role addresses (info@, contact@ …) on the organisation's own domain. */
export function classifyBusinessEmail(email: string, siteHost: string): EmailVerdict {
  const address = email.trim().toLowerCase().replace(/^mailto:/, "").split("?")[0]!;
  const m = address.match(/^([a-z0-9._%+-]+)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/);
  if (!m) return { ok: false, reason: "Not a valid email address." };
  const [, local, domain] = m as unknown as [string, string, string];
  if (FREE_MAIL.has(domain)) return { ok: false, reason: "Free-mail addresses are never used." };
  if (!ROLE_LOCALS.has(local)) return { ok: false, reason: "Not a role address (info@, contact@, press@, partners@, support@ …)." };
  const host = hostOf(siteHost);
  if (!host || !isOwnDomain(domain, host)) return { ok: false, reason: "The address is not on the organisation's own domain." };
  return { ok: true, address };
}

/** Role addresses on the site's own domain found in a page (mailto: links and visible text). Never guesses patterns. */
export function extractRoleEmails(html: string, siteHost: string): string[] {
  const found = new Set<string>();
  for (const m of html.matchAll(/mailto:([^"'?\s>]+)/gi)) found.add(decodeURIComponent(m[1]!));
  for (const m of html.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g)) found.add(m[0]);
  const out: string[] = [];
  for (const e of found) {
    const v = classifyBusinessEmail(e, siteHost);
    if (v.ok && !out.includes(v.address)) out.push(v.address);
  }
  return out;
}

const CCTLD_TO_ISO: Record<string, string> = { uk: "GB" };

/** ISO-3166 alpha-2 from a country name, a code, or a country-code TLD; "" when unknown. */
export function normalizeCountry(value: string, host?: string | null): string {
  const v = value.trim();
  if (/^[A-Za-z]{2}$/.test(v)) return v.toUpperCase() === "UK" ? "GB" : v.toUpperCase();
  const names: Record<string, string> = {
    canada: "CA", germany: "DE", deutschland: "DE", "united kingdom": "GB", "great britain": "GB", england: "GB", "united states": "US", usa: "US",
    "united states of america": "US", france: "FR", spain: "ES", italy: "IT", netherlands: "NL", ireland: "IE", australia: "AU", "new zealand": "NZ",
    austria: "AT", switzerland: "CH", belgium: "BE", sweden: "SE", norway: "NO", denmark: "DK", finland: "FI", poland: "PL", portugal: "PT", india: "IN", nigeria: "NG",
  };
  const byName = names[v.toLowerCase()];
  if (byName) return byName;
  const tld = host?.split(".").pop() ?? "";
  if (tld.length === 2) return CCTLD_TO_ISO[tld] ?? tld.toUpperCase();
  return "";
}
