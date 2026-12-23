// Prerender every route to static HTML using the SSR bundle, then write sitemap.xml and robots.txt.
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const ssr = path.join(root, "dist-ssr");

const mod = await import(pathToFileURL(path.join(ssr, "entry-server.js")).href);
const { routes, notFoundRoute, render, head, site } = mod;

const template = readFileSync(path.join(dist, "index.html"), "utf8");
if (!template.includes("<!--app-->") || !template.includes("<!--head-->")) {
  throw new Error("index.html template is missing the <!--head--> or <!--app--> marker");
}

const page = (route) =>
  template.replace("<!--head-->", head(route)).replace("<!--app-->", render(route.path));

for (const route of routes) {
  const dir = route.path === "/" ? dist : path.join(dist, ...route.path.split("/").filter(Boolean));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "index.html"), page(route));
}
writeFileSync(path.join(dist, "404.html"), page(notFoundRoute));

const today = new Date().toISOString().slice(0, 10);
const urls = routes
  .map((r) => `  <url><loc>${site.url}${r.path === "/" ? "/" : r.path}</loc><lastmod>${today}</lastmod><priority>${r.priority}</priority></url>`)
  .join("\n");
writeFileSync(path.join(dist, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
writeFileSync(path.join(dist, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${site.url}/sitemap.xml\n`);

rmSync(ssr, { recursive: true, force: true });
console.log(`prerendered ${routes.length} routes + 404, sitemap.xml, robots.txt`);
