import { asc, eq } from "drizzle-orm";
import { headers } from "next/headers";
import type { Metadata } from "next";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { Card, CardTitle, Empty, PageHeader, btnDanger, btnGhost, formatDateTime } from "@/components/ui";
import { getDb } from "@/db";
import { connectors, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { CONNECTOR_SPECS, FORM_KINDS } from "@/lib/connector-specs";
import { CONNECTOR_CATALOG } from "@/server/connectors/registry";
import { STATE_TONE, accountState, connectorMatrix, lastRealSuccessByChannel } from "@/server/autonomy/connector-status";
import { Pill } from "@/components/cc";
import { redirectUriFor } from "@/server/oauth";
import { MastodonForm, SmtpForm, SpecForm } from "./ConnectForms";
import { connectSpec, deleteConnector, reconnectOAuth, retestConnector } from "./actions";

export const metadata: Metadata = { title: "Connections" };
export const dynamic = "force-dynamic";

const STATUS: Record<string, { label: string; className: string }> = {
  operational: { label: "Operational", className: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300" },
  not_configured: { label: "Not configured", className: "bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-300" },
  restricted: { label: "Restricted", className: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300" },
  error: { label: "Error", className: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300" },
};

export default async function ConnectionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const s = await requireSession("admin");
  const sp = await searchParams;
  const db = await getDb();
  const rows = await db.select().from(connectors).where(eq(connectors.organizationId, s.organization.id)).orderBy(asc(connectors.id));
  const productList = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, s.organization.id)).orderBy(asc(products.name));
  const [matrix, real] = await Promise.all([connectorMatrix(db, s.organization.id), lastRealSuccessByChannel(db, s.organization.id)]);
  const matrixOf = new Map(matrix.map((m) => [m.channel, m]));
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  const origin = `${h.get("x-forwarded-proto") ?? (local ? "http" : "https")}://${host}`;
  const port = host.match(/:(\d+)$/)?.[1];
  const origin127 = local ? `http://127.0.0.1${port ? `:${port}` : ""}` : origin;
  const stepsFor = (kind: (typeof FORM_KINDS)[number]) =>
    (CONNECTOR_SPECS[kind]?.steps ?? []).map((t) =>
      t.replace("{redirect}", redirectUriFor("linkedin", origin)).replace("{redirect127}", redirectUriFor("x", origin127))
        .replace("{redirectTiktok}", redirectUriFor("tiktok", origin)),
    );
  const oauthMsg = typeof sp.message === "string" ? sp.message : null;

  return (
    <>
      <PageHeader title="Connections" subtitle="Where Aura can publish and send email. Credentials are stored encrypted and never shown again." />

      <div className="space-y-8">
        {oauthMsg && (
          <p role="status" className={`rounded-lg px-3 py-2 text-sm ${sp.oauth === "ok" ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200" : "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200"}`}>
            {oauthMsg}
          </p>
        )}
        <Card>
          <CardTitle>Channels</CardTitle>
          <ul className="divide-y divide-stone-100 dark:divide-stone-800">
            {CONNECTOR_CATALOG.map((c) => {
              const mine = rows.filter((r) => c.kinds.includes(r.kind));
              const operational = mine.some((r) => r.status === "operational");
              return (
                <li key={c.channel} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 text-sm">
                  <span className="w-32 font-medium">{c.label}</span>
                  <span className="min-w-0 flex-1 text-stone-600 dark:text-stone-300">{c.note}</span>
                  {matrixOf.get(c.channel) && <Pill tone={STATE_TONE[matrixOf.get(c.channel)!.state]}>{matrixOf.get(c.channel)!.state}</Pill>}
                  {c.support === "manual" ? (
                    <span className="rounded-full bg-stone-100 px-2 py-0.5 text-xs font-medium text-stone-700 dark:bg-stone-800 dark:text-stone-300">Manual publishing</span>
                  ) : (
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${operational ? STATUS.operational.className : STATUS.not_configured.className}`}>
                      {operational ? "Operational" : mine.length ? "Needs attention" : "Not connected"}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>

        <section aria-labelledby="conn-h" className="space-y-3">
          <h2 id="conn-h" className="text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">
            Connected accounts
          </h2>
          {rows.length === 0 ? (
            <Empty>Nothing connected yet. Posts to these channels stay as drafts for you to post by hand, or are simulated in safe testing mode.</Empty>
          ) : (
            rows.map((r) => {
              const st = STATUS[r.status] ?? STATUS.error;
              return (
                <Card key={r.id}>
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-2 font-medium">
                        {r.name} <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${st.className}`}>{st.label}</span>{" "}
                        <Pill tone={STATE_TONE[accountState(r, real).state]}>{accountState(r, real).state}</Pill>
                      </p>
                      <p className="mt-0.5 text-xs text-stone-500 dark:text-stone-400">
                        {r.accountLabel && <>Account {r.accountLabel} · </>}
                        {r.lastCheckAt ? `Checked ${formatDateTime(r.lastCheckAt)}` : "Never checked"}
                      </p>
                      {r.lastError && <p className="mt-1 text-xs text-red-700 dark:text-red-300">{r.lastError}</p>}
                    </div>
                    {(r.kind === "linkedin" || r.kind === "x" || r.kind === "tiktok") && (
                      <form action={reconnectOAuth.bind(null, r.id)}>
                        <SubmitButton className={btnGhost} pendingText="Opening…">
                          Reconnect
                        </SubmitButton>
                      </form>
                    )}
                    <form action={retestConnector.bind(null, r.id)}>
                      <SubmitButton className={btnGhost} pendingText="Testing…">
                        Test again
                      </SubmitButton>
                    </form>
                    <form action={deleteConnector.bind(null, r.id)}>
                      <ConfirmButton className={btnDanger} message={`Disconnect ${r.name}? Stored credentials are deleted.`}>
                        Delete
                      </ConfirmButton>
                    </form>
                  </div>
                </Card>
              );
            })
          )}
        </section>

        {FORM_KINDS.map((kind) => {
          const spec = CONNECTOR_SPECS[kind]!;
          return (
            <Card key={kind}>
              <details>
                <summary className="cursor-pointer text-base font-semibold">
                  Connect {spec.title}
                  {spec.costNote && <span className="ml-2 text-xs font-normal text-amber-700 dark:text-amber-300">{spec.costNote}</span>}
                </summary>
                <div className="mt-4">
                  <SpecForm spec={spec} steps={stepsFor(kind)} action={connectSpec.bind(null, kind)} products={productList} />
                </div>
              </details>
            </Card>
          );
        })}
        <Card>
          <CardTitle>Connect Mastodon</CardTitle>
          <MastodonForm products={productList} />
        </Card>
        <Card>
          <CardTitle>Connect email (SMTP)</CardTitle>
          <SmtpForm products={productList} />
        </Card>
      </div>
    </>
  );
}
