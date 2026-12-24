import { and, desc, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { leads, products } from "@/db/schema";
import { getSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { audit } from "@/server/audit";

export const dynamic = "force-dynamic";

function cell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export async function GET(request: Request) {
  const s = await getSession();
  if (!s) return new Response("Sign in required", { status: 401 });
  if (!hasRole(s.role, "editor")) return new Response("Not allowed", { status: 403 });
  const orgId = s.organization.id;
  const param = new URL(request.url).searchParams.get("product");
  const productId = param && /^\d+$/.test(param) ? Number(param) : null;

  const db = await getDb();
  const rows = await db
    .select({ lead: leads, productName: products.name })
    .from(leads)
    .innerJoin(products, eq(leads.productId, products.id))
    .where(and(eq(leads.organizationId, orgId), productId ? eq(leads.productId, productId) : undefined))
    .orderBy(desc(leads.createdAt));

  await audit(db, orgId, { type: "user", id: String(s.user.id) }, "leads.exported", "", { rows: rows.length });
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
