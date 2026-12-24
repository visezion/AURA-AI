import { handleEventsRequest } from "@/server/revenue/ingest";

export const dynamic = "force-dynamic";

/** One conversion per request (scope conversions:write). Same signing and rate-limit rules as /api/v1/events. */
export async function POST(req: Request): Promise<Response> {
  return handleEventsRequest(req, { scope: "conversions:write", endpoint: "conversions", batch: false, maxBody: 16 * 1024 });
}
