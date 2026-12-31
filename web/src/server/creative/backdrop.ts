import type { NewsShortsSettings } from "@/db/schema";
import { decryptSecret } from "../crypto";
import { commonsPhotos, openversePhotos, pexelsPhotos, photoBytes, pixabayPhotos, type Candidate } from "../shorts/footage";
import type { Backdrop } from "./poster";
import { fluxImage, imageMime, type ImageGenKeys } from "../media/flux";

export { ART_SUFFIX, FLUX_MODEL, type ImageGenKeys } from "../media/flux";

/**
 * Background pictures for post images, best first:
 *  1. an AI-made image (FLUX.1 schnell on Cloudflare Workers AI: free daily allowance, Apache-2.0 model whose
 *     pictures may be used commercially), when the owner saved a Cloudflare account ID and token;
 *  2. a stock photo from Pexels (with a saved key) or a freely licensed one from Wikimedia Commons (no key),
 *     credited on the image;
 *  3. the product's own website image.
 * Every step is optional and never throws: without a picture the poster uses a layout that needs none.
 */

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
/** The saved Pixabay key (stock photos), or undefined. */
export const pixabayKeyOf = (settings: NewsShortsSettings | null | undefined) => open(settings?.footage?.pixabay);

const dataUri = (bytes: Uint8Array, type: string) => `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;

/** One AI-made background. Returns null when the service refuses or answers with something that is not a picture. */
export async function aiBackdrop(keys: ImageGenKeys, art: string, opts: { seed?: number; fetcher?: Fetcher; signal?: AbortSignal } = {}): Promise<Backdrop | null> {
  const bytes = await fluxImage(keys, art, opts);
  const type = bytes && imageMime(bytes);
  return bytes && type ? { src: dataUri(bytes, type), ai: true } : null;
}

/** The credit line drawn on the picture: the attribution without its web address. */
export const creditOf = (c: Pick<Candidate, "attribution">) => c.attribution.replace(/\s*\(https?:.*$/, "").slice(0, 90);

/**
 * A stock or freely licensed photo of a scene, from every free source that allows reuse: Pexels and Pixabay (with a
 * saved key), Openverse and Wikimedia Commons (no key). With `accept`, each photo is looked at first (the AI picture
 * check) and the first one that fits is used.
 */
export async function photoBackdrop(
  scene: string,
  opts: { pexels?: string; pixabay?: string; fetcher?: Fetcher; signal?: AbortSignal; download?: (c: Candidate) => Promise<{ bytes: Uint8Array; type: string }>; accept?: (bytes: Uint8Array, c: Candidate) => Promise<boolean>; tries?: number } = {},
): Promise<Backdrop | null> {
  const q = scene.trim();
  if (!q) return null;
  const fetcher = opts.fetcher ?? ((u: string, i?: RequestInit) => fetch(u, i));
  const list: Candidate[] = [];
  const add = async (p: Promise<Candidate[]>) => list.push(...(await p.catch(() => [] as Candidate[])).slice(0, 3));
  if (opts.pexels) await add(pexelsPhotos(opts.pexels, q, fetcher, opts.signal));
  if (opts.pixabay) await add(pixabayPhotos(opts.pixabay, q, fetcher, opts.signal));
  await add(openversePhotos(q, fetcher, opts.signal));
  if (list.length < 3) await add(commonsPhotos(q, fetcher, opts.signal, { retryMs: 1500 }));
  for (const c of list.slice(0, opts.tries ?? 5)) {
    try {
      const got = await (opts.download ? opts.download(c) : photoBytes(c, opts.signal));
      const type = imageMime(got.bytes);
      if (!type) continue;
      if (opts.accept && !(await opts.accept(got.bytes, c))) continue;
      return { src: dataUri(got.bytes, type), credit: creditOf(c) };
    } catch {
      // next one
    }
  }
  return null;
}
