import { connectorFetch, failResponse, healthFromError, linkRanges, mediaFailureNote, norm, stripLinks } from "./http";
import { googleAccessToken } from "./tokens";
import { ConnectorError, mediaKind, type HealthResult, type PersistSecrets, type PublishInput, type PublishResult, type PublishingConnector } from "./types";

/**
 * Google Business Profile (official). Sources: developers.google.com/my-business/reference/rest/v4/
 * accounts.locations.localPosts (create, get, list) and /my-business/reference/businessinformation/rest/v1/
 * locations/get. Google grants API access to a project on request. Links go in the post's button, not the text;
 * pictures are attached by public URL, so without one the update goes out as text.
 */
const POSTS = "https://mybusiness.googleapis.com/v4";
const INFO = "https://mybusinessbusinessinformation.googleapis.com/v1";
const SERVICE = "Google Business Profile";
const HINT = "create a new refresh token and reconnect Google Business Profile";
export const GBP_SUMMARY_MAX = 1500;

type LocalPost = { name: string; summary?: string; searchUrl?: string; state?: string };

export const gbpId = (raw: string, prefix: string) => raw.trim().replace(new RegExp(`^${prefix}/`), "");

/** The update text without links (Google shows them as plain text); the first link becomes the "Learn more" button. */
export function gbpFields(text: string, fallbackLink?: string): { summary: string; link?: string } {
  const link = linkRanges(text)[0]?.uri ?? fallbackLink;
  const s = stripLinks(text).replace(/(Learn more|Find out more|See it here)\s*:?\s*$/i, "").trim();
  return { summary: s.length <= GBP_SUMMARY_MAX ? s : `${s.slice(0, GBP_SUMMARY_MAX - 1).trimEnd()}…`, ...(link ? { link } : {}) };
}

export function createGoogleBusinessConnector(opts: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  accessToken?: string;
  expiresAt?: string;
  accountId: string;
  locationId: string;
  language?: string;
  link?: string;
  persist?: PersistSecrets;
}): PublishingConnector {
  const token = googleAccessToken(SERVICE, HINT, opts);
  const account = gbpId(opts.accountId, "accounts");
  const location = gbpId(opts.locationId, "locations");
  const postsPath = `${POSTS}/accounts/${encodeURIComponent(account)}/locations/${encodeURIComponent(location)}/localPosts`;
  const headers = async (json = false) => ({ Authorization: `Bearer ${await token()}`, ...(json ? { "Content-Type": "application/json" } : {}) });

  async function create(body: Record<string, unknown>, signal?: AbortSignal): Promise<LocalPost> {
    const res = await connectorFetch(SERVICE, postsPath, { method: "POST", headers: await headers(true), body: JSON.stringify(body), sends: true, signal });
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    const p = (await res.json()) as LocalPost;
    if (!p.name) throw new ConnectorError("Google accepted the update but returned no id.", false, true);
    return p;
  }

  return {
    capabilities: { publish: true, metrics: true, email: false },

    async check(): Promise<HealthResult> {
      try {
        const res = await connectorFetch(SERVICE, `${INFO}/locations/${encodeURIComponent(location)}?readMask=name,title`, { headers: await headers() });
        if (!res.ok) await failResponse(SERVICE, res, HINT);
        const l = (await res.json()) as { title?: string };
        return { ok: true, status: "operational", accountLabel: l.title ?? `location ${location}` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      const f = gbpFields(input.text, opts.link);
      const base: Record<string, unknown> = {
        languageCode: opts.language || "en",
        summary: f.summary,
        topicType: "STANDARD",
        ...(f.link ? { callToAction: { actionType: "LEARN_MORE", url: f.link } } : {}),
      };
      let mediaNote: string | undefined;
      const media = input.media;
      if (media) {
        if (mediaKind(media) === "image" && media.publicUrl) {
          try {
            const p = await create({ ...base, media: [{ mediaFormat: "PHOTO", sourceUrl: media.publicUrl }] }, signal);
            return { externalId: p.name, url: p.searchUrl ?? "", mediaNote: "attached" };
          } catch (err) {
            if (signal?.aborted || (err instanceof ConnectorError && (err.unknownOutcome || err.retryable))) throw err;
            mediaNote = mediaFailureNote("image", err);
          }
        } else {
          mediaNote = `Posted without the ${mediaKind(media)}: Google Business Profile only takes pictures from a public web address${media.publicUrl ? "" : " (set AURA_PUBLIC_URL)"}.`;
        }
      }
      const p = await create(base, signal);
      return { externalId: p.name, url: p.searchUrl ?? "", ...(mediaNote ? { mediaNote } : {}) };
    },

    async getStatus(externalId: string) {
      const res = await connectorFetch(SERVICE, `${POSTS}/${externalId.split("/").map(encodeURIComponent).join("/")}`, { headers: await headers() });
      if (res.status === 404) return { exists: false };
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const p = (await res.json()) as LocalPost;
      return { exists: p.state !== "REJECTED", url: p.searchUrl };
    },

    async findByIdempotency(text: string): Promise<PublishResult | null> {
      const res = await connectorFetch(SERVICE, `${postsPath}?pageSize=10`, { headers: await headers() });
      if (!res.ok) return null;
      const want = norm(gbpFields(text).summary);
      const hit = (((await res.json()) as { localPosts?: LocalPost[] }).localPosts ?? []).find((p) => norm(p.summary ?? "") === want);
      return hit ? { externalId: hit.name, url: hit.searchUrl ?? "" } : null;
    },
  };
}
