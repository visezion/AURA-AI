import type { SitePage, SiteProduct } from "@/server/site/pages";
import { normalizeBlocks, type SiteBlock } from "@/server/site/blocks";
import { jsonLdString, renderMarkdown } from "@/server/site/markdown";
import { themeStyle, type SiteTheme } from "@/server/site/theme";
import SignupForm from "../[slug]/SignupForm";

export type PageViewProps = {
  product: SiteProduct;
  page: SitePage;
  theme: SiteTheme;
  related: { href: string; anchor: string }[];
  attribution: Record<string, string>;
};

const btn =
  "inline-flex items-center rounded-lg bg-[var(--site-primary)] px-5 py-3 text-sm font-medium text-[var(--site-on-primary)] shadow-sm hover:brightness-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--site-primary)]";
const link = "text-[var(--site-link)] underline underline-offset-2 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--site-link)]";

function Faq({ items }: { items: { q: string; a: string }[] }) {
  if (!items.length) return null;
  return (
    <section aria-labelledby="faq-h" className="mt-12">
      <h2 id="faq-h" className="text-2xl font-semibold">
        Frequently asked questions
      </h2>
      <div className="mt-4 divide-y divide-[var(--site-accent)]/40 border-y border-[var(--site-accent)]/40">
        {items.map((f, i) => (
          <details key={i} className="group py-3">
            <summary className="cursor-pointer font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--site-link)]">{f.q}</summary>
            <p className="mt-2 whitespace-pre-line text-[var(--site-muted)]">{f.a}</p>
          </details>
        ))}
      </div>
    </section>
  );
}

function Block({ b, first, fallbackTitle }: { b: SiteBlock; first: boolean; fallbackTitle: string }) {
  const isHero = b.type === "hero";
  const title = b.heading || (isHero && first ? fallbackTitle : "");
  return (
    <section className={isHero ? "py-12 sm:py-16" : "mt-12"} aria-label={b.heading ? undefined : b.type}>
      {title && (isHero && first ? <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">{title}</h1> : <h2 className="text-2xl font-semibold">{title}</h2>)}
      {b.text && <p className={`mt-4 whitespace-pre-line leading-relaxed ${isHero ? "text-lg" : ""} text-[var(--site-muted)]`}>{b.text}</p>}
      {b.items.length > 0 &&
        (b.type === "steps" ? (
          <ol className="mt-5 list-decimal space-y-3 pl-6">
            {b.items.map((it, i) => (
              <li key={i}>
                {it.title && <strong>{it.title}</strong>} {it.text && <span className="text-[var(--site-muted)]">{it.text}</span>}
              </li>
            ))}
          </ol>
        ) : (
          <ul className="mt-5 grid gap-4 sm:grid-cols-2">
            {b.items.map((it, i) => (
              <li key={i} className="rounded-xl border border-[var(--site-accent)]/50 p-4">
                {it.title && <h3 className="font-semibold">{it.title}</h3>}
                {it.text && <p className="mt-1 text-[var(--site-muted)]">{it.text}</p>}
              </li>
            ))}
          </ul>
        ))}
      {b.table && (
        <div className="mt-5 overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            {b.table.head.length > 0 && (
              <thead>
                <tr>
                  {b.table.head.map((h, i) => (
                    <th key={i} scope="col" className="border-b border-[var(--site-accent)] p-2 font-semibold">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {b.table.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((c, j) => (
                    <td key={j} className="border-b border-[var(--site-accent)]/40 p-2">
                      {c}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Faq items={b.faq} />
      {b.cta && (
        <p className="mt-6">
          <a href={b.cta.href} className={btn}>
            {b.cta.label}
          </a>
        </p>
      )}
    </section>
  );
}

/** Server-rendered public page (landing, article, FAQ, comparison, ...). Everything dynamic is escaped by React or renderMarkdown. */
export default function PageView({ product, page, theme, related, attribution }: PageViewProps) {
  const blocks = normalizeBlocks(page.blocks);
  const hasH1 = blocks.some((b, i) => i === 0 && b.type === "hero");
  const blockFaq = blocks.some((b) => b.faq.length > 0);
  const bodyHtml = page.body ? renderMarkdown(page.body) : "";
  const ld = (page.jsonLd ?? []).filter((x) => x && typeof x === "object");
  return (
    <div style={themeStyle(theme)} className="min-h-screen bg-[var(--site-bg)] text-[var(--site-text)]">
      <a
        href="#main"
        className="absolute left-2 top-2 z-10 -translate-y-16 rounded bg-[var(--site-primary)] px-3 py-2 text-[var(--site-on-primary)] focus:translate-y-0"
      >
        Skip to content
      </a>
      <header className="border-b border-[var(--site-accent)]/40 px-6 py-4">
        <nav aria-label="Site" className="mx-auto flex max-w-3xl items-center justify-between">
          <a href={`/p/${product.slug}`} className="font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--site-link)]">
            {product.name}
          </a>
          <a href="#signup" className={link}>
            Sign up
          </a>
        </nav>
      </header>
      <main id="main" tabIndex={-1} className="mx-auto max-w-3xl px-6 pb-16 outline-none">
        {!hasH1 && (
          <header className="pt-10">
            <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{page.title}</h1>
            {page.metaDescription && <p className="mt-3 text-lg text-[var(--site-muted)]">{page.metaDescription}</p>}
          </header>
        )}
        {blocks.map((b, i) => (
          <Block key={i} b={b} first={i === 0} fallbackTitle={page.title} />
        ))}
        {bodyHtml && (
          <article
            className="mt-8 leading-relaxed [&_a]:text-[var(--site-link)] [&_a]:underline [&_blockquote]:border-l-4 [&_blockquote]:border-[var(--site-accent)] [&_blockquote]:pl-4 [&_code]:rounded [&_code]:bg-black/5 [&_code]:px-1 [&_h2]:mt-10 [&_h2]:text-2xl [&_h2]:font-semibold [&_h3]:mt-8 [&_h3]:text-xl [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:mt-4 [&_pre]:mt-4 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-black/5 [&_pre]:p-3 [&_table]:mt-4 [&_table]:w-full [&_td]:border [&_td]:border-[var(--site-accent)]/50 [&_td]:p-2 [&_th]:border [&_th]:border-[var(--site-accent)] [&_th]:p-2 [&_th]:text-left [&_ul]:list-disc [&_ul]:pl-6"
            dangerouslySetInnerHTML={{ __html: bodyHtml }}
          />
        )}
        {!blockFaq && <Faq items={page.faq ?? []} />}
        {related.length > 0 && (
          <nav aria-labelledby="related-h" className="mt-12">
            <h2 id="related-h" className="text-xl font-semibold">
              Related
            </h2>
            <ul className="mt-3 list-disc space-y-1 pl-6">
              {related.map((r) => (
                <li key={r.href}>
                  <a href={r.href} className={link}>
                    {r.anchor}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <section id="signup" aria-labelledby="signup-h" className="mt-14 rounded-2xl border border-[var(--site-accent)]/60 p-6">
          <h2 id="signup-h" className="text-xl font-semibold">
            Stay in the loop
          </h2>
          <p className="mb-5 mt-1 text-sm text-[var(--site-muted)]">Leave your email to hear about {product.name}.</p>
          <SignupForm slug={product.slug} productName={product.name} attribution={attribution} pageId={page.id} variant={page.variantKey || undefined} />
        </section>
        {ld.map((j, i) => (
          <script key={i} type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdString(j) }} />
        ))}
      </main>
      <footer className="border-t border-[var(--site-accent)]/40 px-6 py-6 text-center text-xs text-[var(--site-muted)]">
        &copy; {new Date().getFullYear()} {product.name}
      </footer>
    </div>
  );
}
