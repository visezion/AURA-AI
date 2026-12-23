// Static API contract check: every api("METHOD", path, ...) call in src/ must exist in
// src/api/openapi.json (generated from the FastAPI app by backend/scripts/export_openapi.py).
// Also checks inline `query: {...}` keys and inline `body: {...}` keys / required fields.
// Usage: node scripts/contract-check.mjs   (exit 1 on any mismatch)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(root, "src");
const BASE = "/api/v1";
// Template variables typed as a string-literal union (e.g. `action: "archive" | "restore"`) are
// expanded to every member, using the nearest preceding declaration in the same file.
function unionBefore(ctx, name) {
  const re = new RegExp(`\\b${name}\\s*:\\s*((?:"[\\w-]+"\\s*\\|?\\s*)+)`, "g");
  let last = null;
  let m;
  while ((m = re.exec(ctx.text)) && m.index < ctx.callIdx) last = m[1];
  return last ? [...last.matchAll(/"([\w-]+)"/g)].map((x) => x[1]) : null;
}

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
}

// ---- tiny scanner helpers -------------------------------------------------
function skipString(s, i) {
  const q = s[i];
  i++;
  while (i < s.length && s[i] !== q) {
    if (s[i] === "\\") i++;
    else if (q === "`" && s[i] === "$" && s[i + 1] === "{") i = matchClose(s, i + 1);
    i++;
  }
  return i;
}
function matchClose(s, i) {
  const open = s[i];
  const close = { "(": ")", "{": "}", "[": "]" }[open];
  let depth = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'" || c === "`") { i = skipString(s, i); continue; }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return i; }
  }
  throw new Error("unbalanced: " + s.slice(0, 80));
}
function splitTop(s, sep = ",") {
  const parts = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'" || c === "`") { const j = skipString(s, i); cur += s.slice(i, j + 1); i = j; continue; }
    if (c === "(" || c === "{" || c === "[") { const j = matchClose(s, i); cur += s.slice(i, j + 1); i = j; continue; }
    if (c === sep) { parts.push(cur); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim() !== "") parts.push(cur);
  return parts.map((p) => p.trim());
}
function topLevelIndex(s, ch) {
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'" || c === "`") { i = skipString(s, i); continue; }
    if (c === "(" || c === "{" || c === "[") { i = matchClose(s, i); continue; }
    if (c === ch) return i;
  }
  return -1;
}

// ---- path expression evaluator ---------------------------------------------
function parseDefs(text) {
  const consts = {};
  const defs = {};
  for (const m of text.matchAll(/^\s*(?:export\s+)?const\s+(\w+)\s*=\s*"([^"]*)"\s*;/gm)) consts[m[1]] = m[2];
  const re = /^\s*(?:export\s+)?const\s+(\w+)\s*=\s*\(/gm;
  let m;
  while ((m = re.exec(text))) {
    const openIdx = m.index + m[0].length - 1;
    let closeIdx;
    try { closeIdx = matchClose(text, openIdx); } catch { continue; }
    const arrow = /^\s*(?::[^=]+)?=>\s*/.exec(text.slice(closeIdx + 1));
    if (!arrow) continue;
    const bodyStart = closeIdx + 1 + arrow[0].length;
    if (text[bodyStart] === "{") continue; // block bodies are not path helpers
    let end = bodyStart;
    try {
      for (; end < text.length; end++) {
        const c = text[end];
        if (c === '"' || c === "'" || c === "`") { end = skipString(text, end); continue; }
        if (c === "(" || c === "{" || c === "[") { end = matchClose(text, end); continue; }
        if (c === ";") break;
      }
    } catch { continue; }
    const params = splitTop(text.slice(openIdx + 1, closeIdx)).map((p) => {
      const eq = topLevelIndex(p, "=");
      return { name: (eq >= 0 ? p.slice(0, eq) : p).split(":")[0].trim(), dflt: eq >= 0 ? p.slice(eq + 1).trim() : null };
    });
    defs[m[1]] = { params, body: text.slice(bodyStart, end) };
  }
  return { consts, defs };
}

function cross(a, b) { const out = []; for (const x of a) for (const y of b) out.push(x + y); return out; }

function evalExpr(expr, ctx, env = {}) {
  expr = expr.trim();
  const q = topLevelIndex(expr, "?");
  if (q > 0 && expr[q + 1] !== "?" && expr[q + 1] !== ".") {
    const rest = expr.slice(q + 1);
    const c = topLevelIndex(rest, ":");
    if (c > 0) return [...evalExpr(rest.slice(0, c), ctx, env), ...evalExpr(rest.slice(c + 1), ctx, env)];
  }
  if (/^(["'])(.*)\1$/s.test(expr)) return [expr.slice(1, -1)];
  if (expr[0] === "`" && expr[expr.length - 1] === "`") {
    let variants = [""];
    const s = expr.slice(1, -1);
    let lit = "";
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "$" && s[i + 1] === "{") {
        const j = matchClose(s, i + 1);
        variants = cross(variants, [lit]); lit = "";
        const inner = evalExpr(s.slice(i + 2, j), ctx, env);
        const next = [];
        for (const v of variants) for (const w of inner) next.push(v + w);
        variants = next;
        i = j;
      } else lit += s[i];
    }
    return cross(variants, [lit]);
  }
  const m = /^(\w+)\s*\(([\s\S]*)\)$/.exec(expr);
  if (m) {
    const [, name, argsText] = m;
    const args = splitTop(argsText);
    if (name === "encodeURIComponent" || name === "String") return ["{}"];
    if (name === "tenantPath") return cross(["/tenants/{}"], args[1] ? evalExpr(args[1], ctx, env) : [""]);
    if (name === "workspacePath") return cross(["/tenants/{}/workspaces/{}"], args[2] ? evalExpr(args[2], ctx, env) : [""]);
    const def = ctx.defs[name];
    if (def) {
      const local = {};
      def.params.forEach((p, i) => {
        const src = args[i] ?? p.dflt;
        local[p.name] = src === null || src === undefined ? [""] : evalExpr(src, ctx, env);
      });
      return evalExpr(def.body, ctx, local);
    }
    return ["{}"];
  }
  if (/^\w+$/.test(expr)) {
    if (env[expr]) return env[expr];
    if (ctx.consts[expr] !== undefined) return [ctx.consts[expr]];
    const union = unionBefore(ctx, expr); if (union) return union;
    return ["{}"];
  }
  return ["{}"];
}

// ---- OpenAPI -----------------------------------------------------------------
const spec = JSON.parse(fs.readFileSync(path.join(srcDir, "api", "openapi.json"), "utf8"));
const ops = [];
for (const [p, item] of Object.entries(spec.paths)) {
  for (const [method, op] of Object.entries(item)) {
    if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
    ops.push({ method: method.toUpperCase(), path: p, segs: p.split("/").filter(Boolean), op });
  }
}
function deref(schema) {
  let s = schema;
  while (s && s.$ref) s = spec.components.schemas[s.$ref.split("/").pop()];
  return s;
}
function bodySchema(op) {
  const c = op.requestBody?.content?.["application/json"]?.schema;
  return c ? deref(c) : null;
}
function queryParams(op) {
  return new Set((op.parameters || []).filter((p) => p.in === "query").map((p) => p.name));
}
function matchOps(method, template) {
  const segs = (BASE + template).split("/").filter(Boolean);
  return ops.filter((o) => {
    if (o.method !== method || o.segs.length !== segs.length) return false;
    return o.segs.every((s, i) => segs[i] === "{}" || s.startsWith("{") || segs[i] === s);
  });
}

// ---- extraction ----------------------------------------------------------------
function objectKeys(objText) {
  const inner = objText.trim().slice(1, -1);
  const keys = [];
  let spread = false;
  for (const part of splitTop(inner)) {
    if (part.startsWith("...")) { spread = true; continue; }
    const m = /^(?:"([^"]+)"|(\w+))\s*(?::|$)/.exec(part);
    if (m) keys.push(m[1] ?? m[2]);
    else spread = true;
  }
  return { keys, spread };
}
function optionValue(optsText, name) {
  if (!optsText || optsText[0] !== "{") return null;
  for (const part of splitTop(optsText.slice(1, -1))) {
    const m = new RegExp(`^${name}\\s*:\\s*([\\s\\S]*)$`).exec(part);
    if (m) return m[1].trim();
  }
  return null;
}

export { root, spec, deref, matchClose, splitTop };

export function runContractCheck() {
  const problems = [];
  let count = 0;
  for (const file of walk(srcDir)) {
    const text = fs.readFileSync(file, "utf8");
    const ctx = parseDefs(text);
    const re = /\bapi(?:<[^()]*?>)?\(\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,/g;
    let m;
    while ((m = re.exec(text))) {
      const open = text.indexOf("(", m.index + 3);
      const close = matchClose(text, open);
      const args = splitTop(text.slice(open + 1, close));
      const method = m[1];
      const loc = `${path.relative(root, file).replace(/\\/g, "/")}:${text.slice(0, m.index).split("\n").length}`;
      ctx.text = text;
      ctx.callIdx = m.index;
      const variants = [...new Set(evalExpr(args[1], ctx))];
      const results = variants.map((v) => ({ v, hit: matchOps(method, v) }));
      count += results.length;
      if (process.env.CONTRACT_VERBOSE) for (const r of results) console.log(`${loc} ${method} ${r.v} -> ${r.hit.length} op(s)`);
      const failing = results.filter((r) => r.hit.length === 0);
      const passing = results.filter((r) => r.hit.length > 0);
      if (failing.length > 0) {
        for (const f of failing) problems.push(`${loc}  ${method} ${BASE}${f.v}  -> no such route in OpenAPI`);
      }
      const matched = passing.flatMap((r) => r.hit);
      if (!matched.length) continue;
      const shown = passing[0].v;
      const optsText = args[2];
      const qv = optionValue(optsText, "query");
      if (qv && qv[0] === "{") {
        const allowed = new Set();
        matched.forEach((o) => queryParams(o.op).forEach((k) => allowed.add(k)));
        for (const k of objectKeys(qv).keys) {
          if (!allowed.has(k)) problems.push(`${loc}  ${method} ${shown}  query param "${k}" not accepted by backend (allowed: ${[...allowed].join(", ") || "none"})`);
        }
      }
      const bv = optionValue(optsText, "body");
      if (bv && bv[0] === "{" && matched.length === 1) {
        const schema = bodySchema(matched[0].op);
        const { keys, spread } = objectKeys(bv);
        if (!schema) problems.push(`${loc}  ${method} ${shown}  sends a body but backend declares none`);
        else if (schema.properties) {
          for (const k of keys) {
            if (!(k in schema.properties)) problems.push(`${loc}  ${method} ${shown}  body field "${k}" unknown to backend schema (fields: ${Object.keys(schema.properties).join(", ")})`);
          }
          if (!spread) for (const r of schema.required || []) if (!keys.includes(r)) problems.push(`${loc}  ${method} ${shown}  body missing required field "${r}"`);
        }
      }
    }
  }
  return { problems, count };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { problems, count } = runContractCheck();
  if (problems.length) {
    console.error(`API contract check FAILED (${problems.length} problem(s)):`);
    for (const p of problems) console.error("  " + p);
    process.exit(1);
  }
  console.log(`API contract check OK: ${count} call variant(s) matched OpenAPI.`);
}
