import type { NewsShortsSettings } from "@/db/schema";
import { decryptSecret } from "../crypto";
import { commonsPhotos, pexelsPhotos, photoBytes, type Candidate } from "../shorts/footage";
import type { Backdrop } from "./poster";

/**
 * Background pictures for post images, best first:
 *  1. an AI-made image (FLUX.1 schnell on Cloudflare Workers AI: free daily allowance, Apache-2.0 model whose
 *     pictures may be used commercially), when the owner saved a Cloudflare account ID and token;
 *  2. a stock photo from Pexels (with a saved key) or a freely licensed one from Wikimedia Commons (no key),
 *     credited on the image;
 *  3. the product's own website image.
 * Every step is optional and never throws: without a picture the poster uses a layout that needs none.
 */

export type ImageGenKeys = { account: string; token: string };
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

const open = (v?: string) => {
  if (!v) return undefined;
  try {
    return decryptSecret(v) || undefined;
  } catch {
    return undefined;
  }
};

/** The saved Cloudflare Workers AI keys, or null. */
export function imageGenKeysOf(settings: NewsShortsSettings | null | undefined): ImageGenKeys | null {
  const account = open(settings?.footage?.cfAccount);
  const token = open(settings?.footage?.cfToken);
  return account && token ? { account, token } : null;
}

/** The saved Pexels key (stock photos), or undefined. */
export const pexelsKeyOf = (settings: NewsShortsSettings | null | undefined) => open(settings?.footage?.pexels);

export const FLUX_MODEL = "@cf/black-forest-labs/flux-1-schnell";
/** Added to every prompt: the poster draws its own words, so the picture must have none. */
export const ART_SUFFIX = "high quality, professional, striking composition, rich colour, space for a headline, no text, no letters, no words, no logos, no watermark";

const mimeOf = (b: Uint8Array) => (b[0] === 0x89 && b[1] === 0x50 ? "image/png" : b[0] === 0xff && b[1] === 0xd8 ? "image/jpeg" : null);
const dataUri = (bytes: Uint8Array, type: string) => `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;

/** One AI-made background. Returns null when the service refuses or answers with something that is not a picture. */
export async function aiBackdrop(keys: ImageGenKeys, art: string, opts: { seed?: number; fetcher?: Fetcher; signal?: AbortSignal } = {}): Promise<Backdrop | null> {
  const prompt = `${art.trim().replace(/[.\s]+$/, "")}. ${ART_SUFFIX}`.slice(0, 2048);
  const fetcher = opts.fetcher ?? ((u: string, i?: RequestInit) => fetch(u, i));
  const timeout = AbortSignal.timeout(60_000);
  try {
    const res = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(keys.account)}/ai/run/${FLUX_MODEL}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${keys.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, steps: 6, ...(opts.seed !== undefined ? { seed: opts.seed } : {}) }),
      signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const j = (await res.json()) as { result?: { image?: string } };
    const b64 = j.result?.image;
    if (!b64 || b64.length > 16_000_000) return null;
    const bytes = new Uint8Array(Buffer.from(b64, "base64"));
    const type = mimeOf(bytes);
    return type ? { src: dataUri(bytes, type), ai: true } : null;
  } catch {
    return null;
  }
}

/** The credit line drawn on the picture: the attribution without its web address. */
export const creditOf = (c: Pick<Candidate, "attribution">) => c.attribution.replace(/\s*\(https?:.*$/, "").slice(0, 90);

/** A stock or freely licensed photo of a scene. */
export async function photoBackdrop(scene: string, opts: { pexels?: string; fetcher?: Fetcher; signal?: AbortSignal; download?: (c: Candidate) => Promise<{ bytes: Uint8Array; type: string }> } = {}): Promise<Backdrop | null> {
  const q = scene.trim();
  if (!q) return null;
  const fetcher = opts.fetcher ?? ((u: string, i?: RequestInit) => fetch(u, i));
  const list: Candidate[] = [];
  try {
    if (opts.pexels) list.push(...(await pexelsPhotos(opts.pexels, q, fetcher, opts.signal)));
    if (!list.length) list.push(...(await commonsPhotos(q, fetcher, opts.signal, { retryMs: 1500 })));
  } catch {
    return null;
  }
  for (const c of list.slice(0, 4)) {
    try {
      const got = await (opts.download ? opts.download(c) : photoBytes(c, opts.signal));
      const type = mimeOf(got.bytes);
      if (type) return { src: dataUri(got.bytes, type), credit: creditOf(c) };
    } catch {
      // next one
    }
  }
  return null;
}
