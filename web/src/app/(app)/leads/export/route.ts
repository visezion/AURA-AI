import { desc, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { leads, products } from "@/db/schema";

export const dynamic = "force-dynamic";

function cell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export async function GET(request: Request) {
  const param = new URL(request.url).searchParams.get("product");
  const productId = param && /^\d+$/.test(param) ? Number(param) : null;

  const db = await getDb();
  const rows = await db
    .select({ lead: leads, productName: products.name })
    .from(leads)
    .innerJoin(products, eq(leads.productId, products.id))
    .where(productId ? eq(leads.productId, productId) : undefined)
    .orderBy(desc(leads.createdAt));

  const lines = ["name,email,product,consent,source,created_at"];
  for (const { lead, productName } of rows) {
    lines.push(
      [lead.name, lead.email, productName, lead.consent ? "yes" : "no", lead.source, lead.createdAt.toISOString()]
        .map(cell)
        .join(","),
    );
  }

  return new Response(lines.join("\r\n") + "\r\n", {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="leads.csv"',
      "Cache-Control": "no-store",
    },
  });
}
