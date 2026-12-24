#!/usr/bin/env node
// Dependency-free smoke/load test for public endpoints.
//   node scripts/perf.mjs [baseUrl] [--requests 200] [--concurrency 10] [--slug demo]
// Only point it at your own server. Reports p50/p95/p99, throughput and errors per endpoint.
const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const base = (args.find((a) => /^https?:\/\//.test(a)) ?? "http://localhost:3000").replace(/\/$/, "");
const total = Number(flag("requests", 200));
const concurrency = Number(flag("concurrency", 10));
const slug = flag("slug", "perf-test-missing");

// Expected statuses: a 404 on a missing slug/code is a healthy answer, so it is not counted as an error.
const endpoints = [
  { name: "/api/health?live=1", path: "/api/health?live=1", ok: [200] },
  { name: "/api/health", path: "/api/health", ok: [200, 503] },
  { name: `/p/${slug}`, path: `/p/${encodeURIComponent(slug)}`, ok: [200, 404] },
  { name: "/l/<unknown code> (404 path)", path: "/l/perf-missing-code", ok: [404], redirect: "manual" },
];

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;

async function run(ep) {
  const times = [];
  const statuses = {};
  let errors = 0;
  let next = 0;
  const started = performance.now();
  async function worker() {
    while (next++ < total) {
      const t0 = performance.now();
      try {
        const res = await fetch(base + ep.path, { redirect: ep.redirect ?? "follow", signal: AbortSignal.timeout(30_000) });
        await res.arrayBuffer();
        statuses[res.status] = (statuses[res.status] ?? 0) + 1;
        if (!ep.ok.includes(res.status)) errors++;
      } catch {
        errors++;
        statuses.network = (statuses.network ?? 0) + 1;
      }
      times.push(performance.now() - t0);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const secs = (performance.now() - started) / 1000;
  times.sort((a, b) => a - b);
  return {
    endpoint: ep.name,
    requests: times.length,
    rps: +(times.length / secs).toFixed(1),
    p50_ms: +pct(times, 50).toFixed(1),
    p95_ms: +pct(times, 95).toFixed(1),
    p99_ms: +pct(times, 99).toFixed(1),
    errors,
    statuses: JSON.stringify(statuses),
  };
}

console.log(`perf: ${base}  ${total} requests per endpoint, concurrency ${concurrency}`);
const rows = [];
for (const ep of endpoints) {
  await fetch(base + ep.path, { redirect: "manual" }).catch(() => {}); // warm-up (dev mode compiles on first hit)
  rows.push(await run(ep));
}
console.table(rows);
process.exit(rows.some((r) => r.errors > 0) ? 1 : 0);
