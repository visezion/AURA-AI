export type PublishInput = { text: string; idempotencyKey: string; visibility?: "public" | "unlisted" };
export type PublishResult = { externalId: string; url: string };
export type ConnectorCapabilities = { publish: boolean; metrics: boolean; email: boolean };
export type HealthResult = {
  ok: boolean;
  accountLabel?: string;
  error?: string;
  status: "operational" | "error" | "restricted" | "not_configured";
};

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
