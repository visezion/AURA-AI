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
  /** The file contains AI-generated pictures or footage (platforms that ask are told it is synthetic content). */
  synthetic?: boolean;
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
  /**
   * New comments, replies, mentions or reviews from other people on the account's posts (never the account's own),
   * newest first. `posts` are the platform ids of the account's recent posts, for platforms that are read per post.
   */
  listComments?(opts: { posts: string[]; since: Date; signal?: AbortSignal }): Promise<SocialComment[]>;
  /** Posts a public reply to one comment (or review) as the account. */
  replyToComment?(comment: Pick<SocialComment, "externalId" | "postExternalId" | "meta">, text: string, signal?: AbortSignal): Promise<{ externalId: string; url?: string }>;
}

/** Someone else's comment, reply, mention or review on the connected account. */
export type SocialComment = {
  externalId: string;
  /** The account's post (video, thread, review page) it belongs to; "" when it is not on one of its posts. */
  postExternalId: string;
  kind: "comment" | "reply" | "mention" | "review";
  author: string;
  text: string;
  createdAt: Date;
  url?: string;
  /** Review stars (1 to 5). */
  rating?: number;
  /** Platform details the reply needs (Bluesky: cid and thread root). */
  meta?: Record<string, string>;
};

/** Longest reply AURA posts on each platform (characters); the strictest limit wins where one is unclear. */
export const REPLY_MAX: Record<string, number> = { bluesky: 290, threads: 480, mastodon: 480, youtube: 1000, facebook: 1000, instagram: 900, google_business: 1000 };

export type AudienceStats = { followers: number; following?: number; posts?: number; account?: string };

export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly unknownOutcome = false,
    /** The service refused the token itself (expired, revoked or missing a permission): only a reconnect fixes it. */
    readonly credentials = false,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}
