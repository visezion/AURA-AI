import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV !== "production";
const publicUrlIsHttps = /^https:\/\//i.test(process.env.AURA_PUBLIC_URL ?? "");

/**
 * Content-Security-Policy. Trade-off: Next injects inline bootstrap/flight scripts, and nonces would
 * force every page (including /p/[slug] landing pages) to render dynamically on each request and cannot be
 * checked without running the app, so scripts allow 'unsafe-inline' but only from this origin: no
 * external script hosts, no eval in production, no plugins, no framing, no base-tag or form hijacking.
 * Tailwind output is a same-origin stylesheet; style-src keeps 'unsafe-inline' for Next's style tags.
 * Move to nonces (set in proxy.ts) once all pages are dynamic.
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  // Talk plays the CMO's answers (Kokoro voice clips fetched from /api/talk/speech) from blob: URLs.
  "media-src 'self' blob:",
  `connect-src 'self'${isDev ? " ws: wss:" : ""}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  ...(publicUrlIsHttps && !isDev ? ["upgrade-insecure-requests"] : []),
].join("; ");


const nextConfig: NextConfig = {
  // Self-contained server bundle for the Docker image.
  output: "standalone",
  // PGlite ships WebAssembly and data files that must load from node_modules, not a bundle.
  serverExternalPackages: ["@electric-sql/pglite", "unpdf"],
  poweredByHeader: false,
  devIndicators: false,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: csp },
          { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=(), payment=(), usb=()" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          ...(publicUrlIsHttps ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }] : []),
        ],
      },
    ];
  },
};

export default nextConfig;
