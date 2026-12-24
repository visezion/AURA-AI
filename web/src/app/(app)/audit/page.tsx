import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { Pill, td, th, tableCls, tableWrap, rowCls, prettyJson } from "@/components/cc";
import { Card, Empty, PageHeader, btnSecondary, formatDateTime, input } from "@/components/ui";
import { getDb } from "@/db";
import { auditLog } from "@/db/schema";
import { requireSession } from "@/server/auth";

export const metadata: Metadata = { title: "Audit log" };
export const dynamic = "force-dynamic";

const PAGE = 100;
const ACTORS = ["user", "agent", "system"] as const;

export default async function AuditPage({ searchParams }: { searchParams: Promise<{ actor?: string; q?: string; page?: string }> }) {
  const { organization: org } = await requireSession("admin");
  const sp = await searchParams;
  const actor = (ACTORS as readonly string[]).includes(sp.actor ?? "") ? (sp.actor as (typeof ACTORS)[number]) : null;
  const q = (sp.q ?? "").trim().slice(0, 100);
  const page = Math.max(1, Number(sp.page) || 1);
  const db = await getDb();

  const like = `%${q.replace(/[\%_]/g, (c) => `\${c}`)}%`;
  const where = and(
    eq(auditLog.organizationId, org.id),
    actor ? eq(auditLog.actorType, actor) : undefined,
    q ? or(ilike(auditLog.action, like), ilike(auditLog.target, like), ilike(auditLog.actorId, like), sql`${auditLog.details}::text ilike ${like}`) : undefined,
  );
  const rows = await db
    .select()
    .from(auditLog)
    .where(where)
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(PAGE + 1)
    .offset((page - 1) * PAGE);
  const hasNext = rows.length > PAGE;
  const shown = rows.slice(0, PAGE);

  const href = (p: number) => {
    const params = new URLSearchParams();
    if (actor) params.set("actor", actor);
    if (q) params.set("q", q);
    if (p > 1) params.set("page", String(p));
    const s = params.toString();
    return s ? `/audit?${s}` : "/audit";
  };

  return (
    <>
      <PageHeader title="Audit log" subtitle="Every control change, decision and agent outcome, newest first. Admin and above." />
      <form method="get" action="/audit" className="mb-5 flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor="a-actor" className="mb-1 block text-sm font-medium">Who</label>
          <select id="a-actor" name="actor" defaultValue={actor ?? ""} className={input}>
            <option value="">Anyone</option>
            {ACTORS.map((a) => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
        </div>
        <div className="min-w-56 flex-1">
          <label htmlFor="a-q" className="mb-1 block text-sm font-medium">Search</label>
          <input id="a-q" name="q" defaultValue={q} placeholder="action, target, actor or details" className={input} />
        </div>
        <button type="submit" className={btnSecondary}>Filter</button>
      </form>

      {shown.length === 0 ? (
        <Empty>No audit entries match.</Empty>
      ) : (
        <Card className="p-0">
          <div className={tableWrap}>
            <table className={tableCls}>
              <caption className="sr-only">Audit log, page {page}</caption>
              <thead>
                <tr>
                  <th scope="col" className={th}>When</th>
                  <th scope="col" className={th}>Who</th>
                  <th scope="col" className={th}>Action</th>
                  <th scope="col" className={th}>Target</th>
                  <th scope="col" className={th}>Details</th>
                </tr>
              </thead>
              <tbody className={rowCls}>
                {shown.map((r) => (
                  <tr key={r.id}>
                    <td className={`${td} whitespace-nowrap`}>{formatDateTime(r.createdAt)}</td>
                    <td className={td}>
                      <Pill tone={r.actorType === "user" ? "teal" : r.actorType === "agent" ? "violet" : "grey"}>{r.actorType}</Pill>
                      {r.actorId && <span className="ml-1 text-xs text-stone-500">{r.actorId}</span>}
                    </td>
                    <td className={td}><code className="text-xs">{r.action}</code></td>
                    <td className={`${td} break-all`}>{r.target || "—"}</td>
                    <td className={td}>
                      {Object.keys(r.details).length === 0 ? (
                        "—"
                      ) : (
                        <details>
                          <summary className="cursor-pointer text-xs text-teal-700 dark:text-teal-400">View</summary>
                          <pre className="mt-1 max-w-md overflow-auto rounded bg-stone-50 p-2 text-xs dark:bg-stone-950">{prettyJson(r.details, 2000)}</pre>
                        </details>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <nav aria-label="Pagination" className="mt-4 flex items-center justify-between text-sm">
        {page > 1 ? <Link href={href(page - 1)} className={btnSecondary}>Newer</Link> : <span />}
        <span className="text-stone-500">Page {page}</span>
        {hasNext ? <Link href={href(page + 1)} className={btnSecondary}>Older</Link> : <span />}
      </nav>
    </>
  );
}
