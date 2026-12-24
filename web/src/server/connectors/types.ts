/** A video file for video-only channels (TikTok). Read in byte ranges so large files are never held whole in memory. */
export type PublishMedia = {
  assetId: number;
  mime: string;
  size: number;
  durationMs?: number | null;
  /** Bytes [start, end) of the file. */
  read(start: number, end: number): Promise<Uint8Array>;
};

export type PublishInput = {
  text: string;
  idempotencyKey: string;
  visibility?: "public" | "unlisted";
  /** Title for long-form channels (blogs); taken from a leading "# heading" when missing. */
  title?: string;
  /** Video to upload (video-only channels). */
  media?: PublishMedia;
};
export type PublishResult = { externalId: string; url: string };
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
}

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
