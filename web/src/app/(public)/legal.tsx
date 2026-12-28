import type { Brand } from "@/server/branding";

/** Shared building blocks for the public legal pages. */
export function LegalPage({ title, updated, brand, children }: { title: string; updated: string; brand: Brand; children: React.ReactNode }) {
  return (
    <article>
      <h1 className="mb-1 text-2xl font-semibold tracking-tight">{title}</h1>
      <p className="mb-8 text-sm text-stone-500 dark:text-stone-400">
        {brand.appName} by {brand.companyName} · Last updated {updated}
      </p>
      <div className="space-y-6 text-sm leading-6">{children}</div>
    </article>
  );
}

export function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export const linkClass = "text-teal-700 underline dark:text-teal-400";

/** "contact us at …": the privacy contact from Settings › Branding, else the company website, else vicezion.com. */
export function ContactLink({ brand }: { brand: Brand }) {
  if (brand.contact?.kind === "email") {
    return (
      <a className={linkClass} href={`mailto:${brand.contact.value}`}>
        {brand.contact.value}
      </a>
    );
  }
  const url = brand.contact?.value ?? brand.websiteUrl ?? "https://vicezion.com/";
  return (
    <a className={linkClass} href={url} target="_blank" rel="noreferrer">
      {url.replace(/^https?:\/\//, "").replace(/\/$/, "")}
    </a>
  );
}
