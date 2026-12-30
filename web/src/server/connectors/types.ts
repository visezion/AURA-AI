/** An image or video from Creative Studio storage. Read in byte ranges so large files are never held whole in memory. */
export type PublishMedia = {
  assetId: number;
  mime: string;
  size: number;
  kind?: "image" | "video";
  /** Alt text (from the asset title); platforms use it for accessibility. */
  alt?: string;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  /**
   * Address where the internet can fetch this file (AURA's /media route), set only when AURA_PUBLIC_URL is a public
   * address. Instagram images, Threads and Google Business Profile can only attach media by URL.
   */
  publicUrl?: string;
  /** Bytes [start, end) of the file. */
  read(start: number, end: number): Promise<Uint8Array>;
};

export type PublishInput = {
  text: string;
  idempotencyKey: string;
  visibility?: "public" | "unlisted";
  /** Title for long-form channels (blogs); taken from a leading "# heading" when missing. */
  title?: string;
  /** Image or video to attach. Visual channels fall back to text-only when its upload fails (see PublishResult.mediaNote). */
  media?: PublishMedia;
  /** The original address of an article that is republished elsewhere (blogs set it as the canonical link). */
  canonicalUrl?: string;
  /** What kind of post it is, where a platform files posts by category (YouTube: News & Politics). */
  category?: "news";
};
export type PublishResult = {
  externalId: string;
  url: string;
  /** Set when media was requested: "attached" or why the post went out as text only. */
  mediaNote?: string;
};

export const mediaKind = (m: Pick<PublishMedia, "mime" | "kind">): "image" | "video" => m.kind ?? (m.mime.startsWith("video/") ? "video" : "image");

/** Reads the whole file (refuses above maxBytes so a huge file never fills memory). */
export async function readWholeMedia(media: PublishMedia, maxBytes: number): Promise<Uint8Array> {
  if (media.size > maxBytes) throw new ConnectorError(`The ${mediaKind(media)} is ${Math.ceil(media.size / 1024)} KB, over this platform's ${Math.floor(maxBytes / 1024)} KB limit.`, false);
  return media.read(0, media.size);
}
export type ConnectorCapabilities = { publish: boolean; metrics: boolean; email: boolean };
export type HealthResult = {
  ok: boolean;
  accountLabel?: string;
  error?: string;
  status: "operational" | "error" | "restricted" | "not_configured";
};

/** Saves rotated credentials (e.g. OAuth refresh) back to the encrypted connector row. */
export type PersistSecrets = (secrets: Record<string, string>) => Promise<void>;

export interface PublishingConnector {
  capabilities: ConnectorCapabilities;
  check(): Promise<HealthResult>;
  publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult>;
  getStatus(externalId: string): Promise<{ exists: boolean; url?: string; metrics?: Record<string, number> }>;
  findByIdempotency?(text: string): Promise<PublishResult | null>;
  /** Follower counts of the connected account, as the platform reports them. Absent where the platform does not offer them for free. */
  getAudience?(): Promise<AudienceStats>;
}

export type AudienceStats = { followers: number; following?: number; posts?: number; account?: string };

export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly unknownOutcome = false,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}
