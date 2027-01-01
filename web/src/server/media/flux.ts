/**
 * AI-made pictures with FLUX.1 schnell on Cloudflare Workers AI: a free daily allowance and an Apache-2.0 model whose
 * pictures may be used commercially. Used for post backgrounds and, when no real footage fits a sentence, as a
 * clearly illustrative still in a video (labelled "AI-generated image").
 */

export type ImageGenKeys = { account: string; token: string };
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export const FLUX_MODEL = "@cf/black-forest-labs/flux-1-schnell";
/** Added to every prompt: the poster or video draws its own words, so the picture must have none. */
export const ART_SUFFIX = "high quality, professional, striking composition, rich colour, space for a headline, no text, no letters, no words, no logos, no watermark";

export const imageMime = (b: Uint8Array) => (b[0] === 0x89 && b[1] === 0x50 ? "image/png" : b[0] === 0xff && b[1] === 0xd8 ? "image/jpeg" : null);

/** One picture (JPEG or PNG bytes), or null when the service refuses or answers with something that is not a picture. */
export async function fluxImage(keys: ImageGenKeys, art: string, opts: { fetcher?: Fetcher; signal?: AbortSignal } = {}): Promise<Uint8Array | null> {
  const prompt = `${art.trim().replace(/[.\s]+$/, "")}. ${ART_SUFFIX}`.slice(0, 2048);
  const fetcher = opts.fetcher ?? ((u: string, i?: RequestInit) => fetch(u, i));
  const timeout = AbortSignal.timeout(60_000);
  try {
    const res = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(keys.account)}/ai/run/${FLUX_MODEL}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${keys.token}`, "Content-Type": "application/json" },
      // FLUX schnell takes only a prompt and steps: any other field (a seed) makes Cloudflare refuse the request.
      body: JSON.stringify({ prompt, steps: 6 }),
      signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
    });
    if (!res.ok) {
      // Said once in the worker's log, so a refused key or request is visible (the reply never holds the token).
      console.warn(`AI picture refused by Cloudflare (${res.status}): ${(await res.text().catch(() => "")).slice(0, 300)}`);
      return null;
    }
    const j = (await res.json()) as { result?: { image?: string } };
    const b64 = j.result?.image;
    if (!b64 || b64.length > 16_000_000) return null;
    const bytes = new Uint8Array(Buffer.from(b64, "base64"));
    return imageMime(bytes) ? bytes : null;
  } catch {
    return null;
  }
}
