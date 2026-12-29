import { getSystemDb } from "@/db";
import { unsubscribeOutreach } from "@/server/acquisition/unsubscribe";
import { redirectTo } from "@/server/redirect";

export const dynamic = "force-dynamic";

const text = (body: string, status: number) => new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

/** RFC 8058 one-click unsubscribe: no session, no confirmation page. */
export async function POST(_req: Request, ctx: { params: Promise<{ token: string }> }): Promise<Response> {
  const { token } = await ctx.params;
  const r = await unsubscribeOutreach(await getSystemDb(), token);
  return r.ok ? text("Unsubscribed.", 200) : text("This link is not valid.", 404);
}

/** A person opening the link: send them to the confirmation page (a GET never changes anything, so mail scanners are harmless). */
export async function GET(_req: Request, ctx: { params: Promise<{ token: string }> }): Promise<Response> {
  const { token } = await ctx.params;
  return redirectTo(`/b/u/${encodeURIComponent(token)}`, 303);
}
