import type { Metadata } from "next";
import { Callout } from "@/components/cc";
import { Card, CardTitle, PageHeader, btnSecondary } from "@/components/ui";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { UPDATE_REPO, currentVersion, isNewer, latestRelease, readUpdateLog, readUpdateStatus, updaterReady } from "@/server/updates";
import { checkForUpdates } from "./actions";
import { Updater } from "./updater";

export const metadata: Metadata = { title: "Updates" };
export const dynamic = "force-dynamic";

export default async function UpdatesPage() {
  const { role } = await requireSession("admin");
  const [{ release, checkedAt, error }, ready, status, log] = await Promise.all([latestRelease(), updaterReady(), readUpdateStatus(), readUpdateLog()]);
  const current = currentVersion();
  const newer = release && isNewer(release.tag, current) ? release : null;
  const canInstall = hasRole(role, "admin");

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <PageHeader
        title="Updates"
        subtitle="New versions of Aura are published as GitHub releases. Install them here; the server backs up its database first and goes back to the previous version if the new one does not start."
        action={
          <form action={checkForUpdates}>
            <button className={btnSecondary}>Check now</button>
          </form>
        }
      />

      <Card>
        <dl className="grid gap-4 sm:grid-cols-3">
          <div>
            <dt className="text-xs text-stone-500 dark:text-stone-400">This server runs</dt>
            <dd className="text-xl font-semibold text-stone-900 dark:text-stone-50">{current}</dd>
          </div>
          <div>
            <dt className="text-xs text-stone-500 dark:text-stone-400">Newest release</dt>
            <dd className="text-xl font-semibold text-stone-900 dark:text-stone-50">{release?.tag ?? "none yet"}</dd>
          </div>
          <div>
            <dt className="text-xs text-stone-500 dark:text-stone-400">Last checked</dt>
            <dd className="text-sm text-stone-700 dark:text-stone-300">{checkedAt ? new Date(checkedAt).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "never"}</dd>
          </div>
        </dl>
        {error && <p className="mt-3 text-sm text-amber-700 dark:text-amber-400">Could not reach GitHub: {error}</p>}
        <p className="mt-3 text-sm text-stone-600 dark:text-stone-400">
          {newer ? (
            <>
              <span className="font-semibold text-teal-700 dark:text-teal-300">{newer.tag} is available.</span> Released {newer.publishedAt ? newer.publishedAt.slice(0, 10) : ""} on{" "}
              <a className="underline" href={newer.url} target="_blank" rel="noreferrer">
                github.com/{UPDATE_REPO}
              </a>
              .
            </>
          ) : release && error ? (
            `The last successful check found ${release.tag}; it could not be confirmed just now.`
          ) : release ? (
            "Aura is up to date."
          ) : error ? (
            "Aura could not check for new releases. It tries again automatically."
          ) : (
            "No release has been published yet."
          )}
        </p>
        <div className="mt-4">
          <Updater latest={newer?.tag ?? null} current={current} canInstall={canInstall} ready={ready.ok} initial={{ version: current, status, log }} />
        </div>
      </Card>

      {!ready.ok && (
        <Callout tone="amber" title="One-time setup needed on the server">
          {ready.why}
        </Callout>
      )}

      {newer && newer.notes && (
        <Card>
          <CardTitle>What is new in {newer.tag}</CardTitle>
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words font-sans text-sm text-stone-700 dark:text-stone-300">{newer.notes.replace(/\*\*/g, "")}</pre>
        </Card>
      )}
    </div>
  );
}
