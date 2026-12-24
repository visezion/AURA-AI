import { handleEventsRequest } from "@/server/revenue/ingest";

export const dynamic = "force-dynamic";

/** One event, or { events: [...] } with up to 100 (scope events:write). Visits are aggregated, never stored per visitor. */
export async function POST(req: Request): Promise<Response> {
  return handleEventsRequest(req, { scope: "events:write", endpoint: "events", batch: true, maxBody: 64 * 1024 });
}
