import { sql } from "drizzle-orm";
import { getSystemDb, query } from "@/db";
import { applyUtm, buildUtm } from "@/server/revenue/utm";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ code: string }> }): Promise<Response> {
  const { code } = await ctx.params;
  if (!/^[0-9A-Za-z]{4,32}$/.test(code)) return new Response("Link not found.", { status: 404 });
  const db = await getSystemDb();
  const rows = await query<{
    target_url: string;
    organization_id: number;
    product_id: number;
    utm: Record<string, string> | null;
    append_utm: boolean;
    slug: string;
  }>(db, sql`
    update tracked_links t set clicks = t.clicks + 1
    from products p
    where t.code = ${code} and p.id = t.product_id
    returning t.target_url, t.organization_id, t.product_id, t.utm, p.append_utm, p.slug
  `);
  const row = rows[0];
  if (!row) return new Response("Link not found.", { status: 404 });
  let target: URL;
  try {
    target = new URL(row.target_url);
  } catch {
    return new Response("Link not found.", { status: 404 });
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return new Response("Link not found.", { status: 404 });
  await query(db, sql`
    insert into daily_stats (organization_id, product_id, day, metric, value)
    values (${row.organization_id}, ${row.product_id}, current_date, 'link_clicks', 1)
    on conflict (product_id, day, metric) do update set value = daily_stats.value + 1
  `);
  if (row.append_utm) {
    const utm = row.utm && Object.keys(row.utm).length > 0 ? row.utm : buildUtm({ code, productSlug: row.slug });
    target = applyUtm(target, utm, code);
  }
  return new Response(null, { status: 302, headers: { Location: target.toString(), "Cache-Control": "no-store" } });
}
