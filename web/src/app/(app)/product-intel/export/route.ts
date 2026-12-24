import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { products } from "@/db/schema";
import { getSession } from "@/server/auth";
import { acceptedSuggestions } from "@/server/agents/product-intel";
import { suggestionsMarkdown } from "../markdown";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const session = await getSession();
  if (!session) return new Response("Sign in required", { status: 401 });
  const id = Number(new URL(req.url).searchParams.get("product"));
  if (!Number.isInteger(id) || id <= 0) return new Response("Missing product", { status: 400 });
  const db = await getDb();
  const [product] = await db
    .select({ id: products.id, name: products.name, slug: products.slug })
    .from(products)
    .where(and(eq(products.id, id), eq(products.organizationId, session.organization.id)));
  if (!product) return new Response("Not found", { status: 404 });
  const items = await acceptedSuggestions(db, session.organization.id, product.id);
  return new Response(suggestionsMarkdown(product.name, items), {
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": `attachment; filename="product-suggestions-${product.slug.replace(/[^a-z0-9-]/gi, "")}.md"`,
      "cache-control": "no-store",
    },
  });
}
