import { getSystemDb } from "@/db";
import { unsubscribeByToken } from "@/server/unsubscribe";

export const dynamic = "force-dynamic";

/** RFC 8058 one-click unsubscribe. */
export async function POST(_req: Request, ctx: { params: Promise<{ token: string }> }): Promise<Response> {
  const { token } = await ctx.params;
  const db = await getSystemDb();
  const ok = await unsubscribeByToken(db, token);
  return new Response(ok ? "Unsubscribed." : "This link is not valid or has already been used.", {
    status: ok ? 200 : 404,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
