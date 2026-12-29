import { asc } from "drizzle-orm";
import type { Metadata } from "next";
import { cache } from "react";
import { getDb } from "@/db";
import { organizations, SOCIAL_NETWORKS, type BrandingSettings, type SocialNetwork } from "@/db/schema";
import { runAsSystem } from "@/db/tenant";

export const DEFAULT_COLOR = "#0f766e"; // Tailwind teal-700, Aura's own accent

export type Brand = {
  appName: string;
  companyName: string;
  tagline: string;
  color: string;
  /** True when the owner picked a colour, so the teal palette must be replaced. */
  customColor: boolean;
  websiteUrl: string | null;
  contact: { kind: "url" | "email"; value: string } | null;
  /** Logo address: the uploaded logo (cache-busted) or Aura's own. */
  logoUrl: string;
  customLogo: boolean;
  socialLinks: { network: SocialNetwork; url: string }[];
};

export const SOCIAL_LABELS: Record<SocialNetwork, string> = {
  tiktok: "TikTok",
  instagram: "Instagram",
  facebook: "Facebook",
  youtube: "YouTube",
  x: "X",
  linkedin: "LinkedIn",
  threads: "Threads",
  pinterest: "Pinterest",
  bluesky: "Bluesky",
  mastodon: "Mastodon",
  telegram: "Telegram",
};

const HEX = /^#[0-9a-f]{6}$/i;

export function resolveBrand(raw: BrandingSettings | null | undefined, orgName?: string): Brand {
  const b = raw ?? {};
  const color = b.primaryColor && HEX.test(b.primaryColor) ? b.primaryColor.toLowerCase() : DEFAULT_COLOR;
  const contact = b.contact?.trim() ? (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.contact.trim()) ? { kind: "email" as const, value: b.contact.trim() } : { kind: "url" as const, value: b.contact.trim() }) : null;
  return {
    appName: b.appName?.trim() || "Aura",
    companyName: b.companyName?.trim() || orgName?.trim() || "Vicezion",
    tagline: b.tagline?.trim() || "Marketing assistant",
    color,
    customColor: color !== DEFAULT_COLOR,
    websiteUrl: b.websiteUrl?.trim() || null,
    contact,
    logoUrl: b.logo ? `/brand/logo?v=${encodeURIComponent(b.logo.updatedAt)}` : "/brand/aura-logo.svg",
    customLogo: Boolean(b.logo),
    socialLinks: SOCIAL_NETWORKS.flatMap((network) => (b.socialLinks?.[network] ? [{ network, url: b.socialLinks[network]! }] : [])),
  };
}

/**
 * Branding for pages without a session (sign-in, public legal pages, the logo route): the installation's first
 * organization. Falls back to Aura's defaults if the database is not reachable (for example during a build).
 */
export const installationBrand = cache(async (): Promise<Brand & { raw: BrandingSettings; organizationId: number | null }> => {
  try {
    const db = await getDb();
    // Await inside: a Drizzle query runs when awaited, and outside runAsSystem it would run with no tenant, so
    // row-level security in Postgres returns no rows and every public page fell back to Aura's defaults.
    const [org] = await runAsSystem(async () =>
      await db
        .select({ id: organizations.id, name: organizations.name, branding: organizations.branding })
        .from(organizations)
        .orderBy(asc(organizations.id))
        .limit(1),
    );
    return { ...resolveBrand(org?.branding, org?.name), raw: org?.branding ?? {}, organizationId: org?.id ?? null };
  } catch {
    return { ...resolveBrand({}), raw: {}, organizationId: null };
  }
});

/** Browser-tab and home-screen icons: the uploaded logo when there is one, else Aura's (app/favicon.ico, icon.png). */
export function brandIcons(brand: Brand): Metadata["icons"] | undefined {
  return brand.customLogo ? { icon: [{ url: brand.logoUrl }], shortcut: [{ url: brand.logoUrl }], apple: [{ url: brand.logoUrl }] } : undefined;
}

/**
 * CSS that swaps Tailwind's teal palette (the app's accent everywhere) for the chosen colour. The chosen colour
 * becomes teal-700; lighter and darker steps are mixed with white and black, so every existing teal-* class follows.
 */
export function themeCss(color: string): string {
  if (!HEX.test(color) || color.toLowerCase() === DEFAULT_COLOR) return "";
  const c = color.toLowerCase();
  const light: [number, number][] = [[50, 7], [100, 14], [200, 28], [300, 45], [400, 64], [500, 80], [600, 91]];
  const dark: [number, number][] = [[800, 82], [900, 66], [950, 45]];
  const vars = [
    ...light.map(([step, pct]) => `--color-teal-${step}:color-mix(in oklab,${c} ${pct}%,white);`),
    `--color-teal-700:${c};`,
    ...dark.map(([step, pct]) => `--color-teal-${step}:color-mix(in oklab,${c} ${pct}%,black);`),
  ];
  return `:root{${vars.join("")}}`;
}
