import { connectorFetch, failResponse, healthFromError } from "./http";
import { ConnectorError, type HealthResult, type PublishInput, type PublishResult, type PublishingConnector } from "./types";

const SERVICE = "LinkedIn";
const HINT = "press Reconnect on the LinkedIn connection";
/** Versioned API month (LinkedIn supports each version for at least a year). */
export const LINKEDIN_VERSION = "202611";

/** LinkedIn "little text" commentary: these characters must be escaped or text after them can be dropped. */
export function escapeLittleText(text: string): string {
  return text.replace(/[\\|{}@[\]()<>#*_~]/g, (c) => `\\${c}`);
}

export const linkedinPostUrl = (urn: string) => `https://www.linkedin.com/feed/update/${urn}/`;

/** Posts to the owner's personal profile with "Share on LinkedIn" (w_member_social). Tokens last 60 days. */
export function createLinkedInConnector(opts: { accessToken: string; expiresAt?: string }): PublishingConnector {
  const auth = { Authorization: `Bearer ${opts.accessToken}` };
  let person: { id: string; name: string } | null = null;

  function assertNotExpired() {
    const exp = opts.expiresAt ? Date.parse(opts.expiresAt) : NaN;
    if (Number.isFinite(exp) && exp <= Date.now()) {
      throw new ConnectorError(`LinkedIn access expired on ${new Date(exp).toISOString().slice(0, 10)} — ${HINT}.`, false);
    }
  }

  async function me(): Promise<{ id: string; name: string }> {
    if (person) return person;
    assertNotExpired();
    const res = await connectorFetch(SERVICE, "https://api.linkedin.com/v2/userinfo", { headers: auth });
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    const j = (await res.json()) as { sub?: string; name?: string };
    if (!j.sub) throw new ConnectorError("LinkedIn did not return your member id (is “Sign in with LinkedIn using OpenID Connect” added?).", false);
    person = { id: j.sub, name: j.name ?? "LinkedIn member" };
    return person;
  }

  return {
    capabilities: { publish: true, metrics: false, email: false },

    async check(): Promise<HealthResult> {
      try {
        const p = await me();
        const exp = opts.expiresAt ? ` · access until ${opts.expiresAt.slice(0, 10)}` : "";
        return { ok: true, status: "operational", accountLabel: `${p.name}${exp}` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      const p = await me();
      const res = await connectorFetch(SERVICE, "https://api.linkedin.com/rest/posts", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json", "Linkedin-Version": LINKEDIN_VERSION, "X-Restli-Protocol-Version": "2.0.0" },
        body: JSON.stringify({
          author: `urn:li:person:${p.id}`,
          commentary: escapeLittleText(input.text),
          visibility: "PUBLIC",
          distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
          lifecycleState: "PUBLISHED",
          isReshareDisabledByAuthor: false,
        }),
        signal,
        sends: true,
      });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const urn = res.headers.get("x-restli-id") ?? res.headers.get("x-linkedin-id") ?? "";
      if (!urn) throw new ConnectorError("LinkedIn accepted the post but returned no id.", false, true);
      return { externalId: urn, url: linkedinPostUrl(urn) };
    },

    async getStatus(externalId: string) {
      // Reading member posts needs a closed permission; the create response is the evidence.
      return { exists: true, url: linkedinPostUrl(externalId) };
    },
  };
}
