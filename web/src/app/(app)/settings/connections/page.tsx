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
import { resolveBrand } from "@/server/branding";
import Link from "next/link";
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
  const brand = resolveBrand(s.organization.branding, s.organization.name);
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
          <CardTitle>For app registrations</CardTitle>
          <p className="mb-3 text-sm text-stone-600 dark:text-stone-300">
            Developer portals (TikTok, Meta, Google, LinkedIn, Pinterest, X…) ask for these when you create an app. They are public pages of this Aura.
            Step-by-step help for every platform is in the{" "}
            <Link href="/settings/connections/guide" className="font-medium text-teal-700 underline dark:text-teal-400">
              Connection guide
            </Link>
            ; name, logo, colour and contact are set in{" "}
            <Link href="/settings/branding" className="font-medium text-teal-700 underline dark:text-teal-400">
              Branding
            </Link>
            .
          </p>
          <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[12rem_1fr]">
            {[
              ["Website / home page", `${origin}/about`],
              ["Privacy Policy URL", `${origin}/privacy`],
              ["Terms of Service URL", `${origin}/terms`],
              ["Data deletion URL", `${origin}/data-deletion`],
              ...(brand.customLogo ? [["Your logo", `${origin}/brand/logo`]] : []),
              ["App icon (1024×1024 PNG)", `${origin}/brand/aura-logo-1024.png`],
              ["App icon (512×512 PNG)", `${origin}/brand/aura-logo-512.png`],
              ["Logo (SVG)", `${origin}/brand/aura-logo.svg`],
              ["App domain", new URL(origin).hostname],
              ...(brand.contact ? [["Contact", brand.contact.kind === "email" ? `mailto:${brand.contact.value}` : brand.contact.value]] : []),
              ["TikTok redirect URI", redirectUriFor("tiktok", origin)],
              ["LinkedIn redirect URL", redirectUriFor("linkedin", origin)],
              ["X callback URL", redirectUriFor("x", origin127)],
              ["Google redirect URI (Search Console)", redirectUriFor("search_console", origin)],
              ["Google redirect URI (YouTube, Business Profile)", "https://developers.google.com/oauthplayground"],
              ["Google redirect URI (YouTube: Reconnect with Google)", redirectUriFor("youtube", origin)],
              ["Google redirect URI (Business Profile: Reconnect with Google)", redirectUriFor("google_business", origin)],
            ].map(([label, url]) => (
              <div key={label} className="contents">
                <dt className="font-medium text-stone-700 dark:text-stone-200">{label}</dt>
                <dd className="min-w-0 break-all font-mono text-xs leading-5">
                  <a href={url} target="_blank" rel="noreferrer" className="text-teal-700 hover:underline dark:text-teal-400">
                    {url}
                  </a>
                </dd>
              </div>
            ))}
          </dl>
        </Card>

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
                    {(r.kind === "linkedin" || r.kind === "x" || r.kind === "tiktok" || r.kind === "youtube" || r.kind === "google_business") && (
                      <form action={reconnectOAuth.bind(null, r.id)}>
                        <SubmitButton className={btnGhost} pendingText="Opening…" title={r.kind === "youtube" || r.kind === "google_business" ? `Sign in with Google again. The OAuth client needs this redirect URI: ${origin}/api/oauth/${r.kind}/callback` : undefined}>
                          {r.kind === "youtube" || r.kind === "google_business" ? "Reconnect with Google" : "Reconnect"}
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
