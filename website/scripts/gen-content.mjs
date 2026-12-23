// Build-time content: plans (API or static fallback) and the changelog (../CHANGELOG.md).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const gen = path.join(root, "src", "generated");

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function inline(raw) {
  let s = esc(raw);
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  // Only absolute http(s) links become anchors; all input is HTML-escaped first.
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)"]+)\)/g, '<a href="$2" rel="noopener noreferrer">$1</a>');
  return s;
}

function markdownToHtml(md) {
  const out = [];
  let list = false;
  let para = [];
  const flush = () => { if (para.length) { out.push(`<p>${inline(para.join(" "))}</p>`); para = []; } };
  const closeList = () => { if (list) { out.push("</ul>"); list = false; } };
  for (const line of md.split(/\r?\n/)) {
    const h = /^(#{2,4})\s+(.*)$/.exec(line);
    const li = /^\s*[-*]\s+(.*)$/.exec(line);
    if (h) { flush(); closeList(); const n = Math.min(h[1].length + 1, 5); out.push(`<h${n}>${inline(h[2])}</h${n}>`); }
    else if (li) { flush(); if (!list) { out.push("<ul>"); list = true; } out.push(`<li>${inline(li[1])}</li>`); }
    else if (!line.trim()) { flush(); closeList(); }
    else if (/^#\s/.test(line)) { /* page title is rendered by the page */ }
    else para.push(line.trim());
  }
  flush(); closeList();
  return out.join("\n");
}

const clPath = path.resolve(root, "..", "CHANGELOG.md");
const md = existsSync(clPath) ? readFileSync(clPath, "utf8") : "No changelog is bundled with this build.";
writeFileSync(path.join(gen, "changelog.json"), JSON.stringify({ html: markdownToHtml(md) }));

const fallback = JSON.parse(readFileSync(path.join(gen, "plans.fallback.json"), "utf8"));
let plans = fallback;
let source = "fallback";
const api = (process.env.VITE_AURA_API_BASE || "").replace(/\/+$/, "");
if (api) {
  try {
    const res = await fetch(`${api}/api/v1/plans`, { signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length) { plans = data; source = "api"; }
    }
  } catch (e) {
    console.warn(`plans: API unavailable (${e.message}); using static fallback`);
  }
}
writeFileSync(path.join(gen, "plans.json"), JSON.stringify({ source, plans }));
console.log(`content: plans from ${source}, changelog ${existsSync(clPath) ? "bundled" : "missing"}`);
