import { renderToString } from "react-dom/server";
import { App } from "./App";
import { site } from "./config";
import { faqs } from "./content";
import { notFoundRoute, resolve, routes, type Route } from "./routes";

export { routes, notFoundRoute, site };

export function render(path: string): string {
  return renderToString(<App path={path} />);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ld = (o: unknown) =>
  `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, "\\u003c")}</script>`;

function structured(route: Route): string[] {
  const out: string[] = [];
  for (const kind of route.jsonLd ?? []) {
    if (kind === "organization") {
      out.push(ld({ "@context": "https://schema.org", "@type": "Organization", name: site.name, url: site.url }));
    } else if (kind === "software") {
      out.push(ld({
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        name: site.name,
        applicationCategory: "BusinessApplication",
        operatingSystem: "Linux, Windows (Docker)",
        description: route.description,
        url: site.url,
      }));
    } else {
      out.push(ld({
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: faqs.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
      }));
    }
  }
  return out;
}

export function head(route: Route): string {
  const notFound = route === notFoundRoute;
  const title = notFound ? `${route.title} | ${site.name}` : route.path === "/" ? route.title : `${route.title} | ${site.name}`;
  const url = `${site.url}${route.path === "/" ? "/" : route.path}`;
  const tags = [
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(route.description)}" />`,
    notFound ? `<meta name="robots" content="noindex" />` : `<link rel="canonical" href="${esc(url)}" />`,
    `<meta property="og:site_name" content="${esc(site.name)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:title" content="${esc(title)}" />`,
    `<meta property="og:description" content="${esc(route.description)}" />`,
    notFound ? "" : `<meta property="og:url" content="${esc(url)}" />`,
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="twitter:title" content="${esc(title)}" />`,
    `<meta name="twitter:description" content="${esc(route.description)}" />`,
    ...structured(route),
  ];
  if (site.apiBase && site.siteKey) {
    tags.push(`<script defer data-site="${esc(site.siteKey)}" src="${esc(site.apiBase)}/api/v1/public/aura.js"></script>`);
  }
  return tags.filter(Boolean).join("\n    ");
}

export { resolve };
