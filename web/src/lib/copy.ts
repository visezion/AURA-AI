/** Pure copy helpers (labels, limits, templates). Safe to import from browser code. */
import type { Channel, Product } from "@/db/schema";

export const ANGLES = ["introduce", "problem", "how-it-works", "question"] as const;
export type Angle = (typeof ANGLES)[number];

export const ANGLE_LABELS: Record<Angle, string> = {
  introduce: "Introduce the product",
  problem: "The problem it solves",
  "how-it-works": "How it works",
  question: "Ask the audience",
};

export const CHANNEL_LABELS: Record<Channel, string> = {
  x: "X",
  mastodon: "Mastodon",
  bluesky: "Bluesky",
  tiktok: "TikTok",
  linkedin: "LinkedIn",
  instagram: "Instagram",
  facebook: "Facebook",
  email: "Email",
  blog: "Blog",
  threads: "Threads",
  youtube: "YouTube",
  pinterest: "Pinterest",
  telegram: "Telegram",
  reddit: "Reddit",
  google_business: "Google Business Profile",
};

export const CHANNEL_LIMITS: Record<Channel, number> = {
  x: 280,
  mastodon: 500,
  bluesky: 300,
  tiktok: 2200,
  linkedin: 3000,
  instagram: 2200,
  facebook: 5000,
  email: 5000,
  blog: 20000,
  threads: 500,
  youtube: 5000,
  pinterest: 500,
  telegram: 1000,
  reddit: 3000,
  google_business: 1500,
};

export type Generated = { body: string; source: "ai" | "template" };

export function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1).trimEnd() + "…";
}

function hashtags(product: Product): string {
  const words = `${product.name} ${product.audience}`
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w.length > 3)
    .slice(0, 4);
  return [...new Set(words)].map((w) => `#${w.replace(/^./, (c) => c.toUpperCase())}`).join(" ");
}

/** Deterministic, fact-only copy used when no AI key is configured. */
export function templatePost(product: Product, channel: Channel, angle: Angle): string {
  const name = product.name;
  const tagline = product.tagline || `Meet ${name}.`;
  const desc = product.description || `${name} is ready for you to try.`;
  const audience = product.audience || "teams like yours";
  const link = product.url ? ` ${product.url}` : "";

  const hooks: Record<Angle, string> = {
    introduce: `${tagline}`,
    problem: `Built for ${audience}: ${name} takes on a job that is usually slow and risky.`,
    "how-it-works": `How ${name} works, in one line: ${desc}`,
    question: `Question for ${audience}: what is the hardest part of this job for you today?`,
  };
  const hook = hooks[angle];

  switch (channel) {
    case "mastodon":
      return clamp(
        `${hook}${angle === "question" ? ` ${name} is our answer.` : ""}${link}

${hashtags(product)}`.trim(),
        CHANNEL_LIMITS.mastodon,
      );
    case "tiktok":
      // Caption for a video post; the video itself is attached as [[video:<asset id>]].
      return clamp(`${hook}${angle === "question" ? ` ${name} is our answer.` : ""}

${hashtags(product)}`.trim(), CHANNEL_LIMITS.tiktok);
    case "bluesky":
      return clamp(`${hook}${angle === "question" ? ` ${name} is our answer.` : ""}${link}`, CHANNEL_LIMITS.bluesky);
    case "x":
      return clamp(`${hook}${angle === "question" ? ` ${name} is our answer.` : ""}${link}`, CHANNEL_LIMITS.x);
    case "linkedin":
      return [hook, "", desc, "", `Who it is for: ${audience}.`, product.url ? `Learn more: ${product.url}` : ""]
        .filter((l, i, a) => l !== "" || a[i - 1] !== "")
        .join("\n")
        .trim();
    case "instagram":
      return [hook, "", desc, "", product.url ? "Link in bio." : "", hashtags(product)].filter(Boolean).join("\n");
    case "facebook":
      return [hook, desc, product.url ? `Find out more: ${product.url}` : ""].filter(Boolean).join("\n\n");
    case "email":
      return [
        `Subject: ${angle === "question" ? `A quick question about ${name}` : tagline}`,
        "",
        "Hi,",
        "",
        hook,
        "",
        desc,
        "",
        product.url ? `See it here: ${product.url}` : "",
        "",
        `— The ${name} team`,
      ].join("\n");
    case "blog":
      return [
        `# ${angle === "how-it-works" ? `How ${name} works` : tagline}`,
        "",
        "## The problem",
        `What ${audience} deal with today.`,
        "",
        "## What " + name + " does",
        desc,
        "",
        "## Getting started",
        product.url ? `Start at ${product.url}.` : "How to try it.",
      ].join("\n");
    case "threads":
    case "telegram":
      return clamp(`${hook}${angle === "question" ? ` ${name} is our answer.` : ""}${link}`, CHANNEL_LIMITS[channel]);
    case "youtube":
    case "pinterest":
    case "reddit":
      // The first line is the title on these platforms; the rest is the description.
      return clamp([tagline, "", desc, product.url ? `\n${product.url}` : ""].join("\n").trim(), CHANNEL_LIMITS[channel]);
    case "google_business":
      return clamp([hook, "", desc, product.url ? `\nLearn more: ${product.url}` : ""].join("\n").trim(), CHANNEL_LIMITS.google_business);
  }
}
