import type { Metadata } from "next";
import Link from "next/link";
import { BrandMark, ThemeStyle } from "@/components/brand";
import { ThemeToggle } from "@/components/theme-toggle";
import { SOCIAL_LABELS, installationBrand } from "@/server/branding";

// Branding comes from the database, so these pages are rendered per request.
export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const brand = await installationBrand();
  return {
    title: { default: brand.appName, template: `%s · ${brand.appName}` },
    ...(brand.customLogo ? { icons: { icon: brand.logoUrl, apple: brand.logoUrl } } : {}),
  };
}

/** Public pages that app registrations (TikTok, Meta, Google, LinkedIn, Pinterest, X…) ask for: home, privacy, terms, data deletion. */
export default async function PublicLayout({ children }: { children: React.ReactNode }) {
  const brand = await installationBrand();
  return (
    <div className="flex min-h-screen flex-col text-stone-800 dark:text-stone-200">
      <ThemeStyle color={brand.color} />
      <header className="border-b border-stone-200 dark:border-stone-800">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-5 py-4">
          <Link href="/about">
            <BrandMark brand={brand} size="sm" />
          </Link>
          <div className="flex items-center gap-3">
            <ThemeToggle />
            <Link href="/login" className="text-sm font-medium text-teal-700 hover:underline dark:text-teal-400">
              Sign in
            </Link>
          </div>
        </div>
      </header>
      <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-10">{children}</main>
      <footer className="border-t border-stone-200 dark:border-stone-800">
        <div className="mx-auto max-w-3xl space-y-3 px-5 py-6 text-sm text-stone-500 dark:text-stone-400">
          {brand.socialLinks.length > 0 && (
            <nav aria-label="Social profiles" className="flex flex-wrap gap-x-4 gap-y-2">
              {brand.socialLinks.map((l) => (
                <a key={l.network} href={l.url} target="_blank" rel="noreferrer me" className="font-medium text-teal-700 hover:underline dark:text-teal-400">
                  {SOCIAL_LABELS[l.network]}
                </a>
              ))}
            </nav>
          )}
          <nav aria-label="Legal" className="flex flex-wrap gap-x-5 gap-y-2">
            <span>
              © {new Date().getFullYear()} {brand.companyName}
            </span>
            {brand.websiteUrl && (
              <a href={brand.websiteUrl} target="_blank" rel="noreferrer" className="hover:underline">
                Website
              </a>
            )}
            <Link href="/about" className="hover:underline">About</Link>
            <Link href="/privacy" className="hover:underline">Privacy Policy</Link>
            <Link href="/terms" className="hover:underline">Terms of Service</Link>
            <Link href="/data-deletion" className="hover:underline">Data deletion</Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
