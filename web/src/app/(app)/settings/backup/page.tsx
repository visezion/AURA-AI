import type { Metadata } from "next";
import { Callout } from "@/components/cc";
import { Card, CardTitle, PageHeader } from "@/components/ui";
import { getDb } from "@/db";
import { requireSession } from "@/server/auth";
import { exportFileInfo, isServerOwner, organizationNames, readMigrateStatus, uploadInfo } from "@/server/migrate";
import { updaterReady } from "@/server/updates";
import { Mover } from "./mover";

export const metadata: Metadata = { title: "Backup & move" };
export const dynamic = "force-dynamic";

export default async function BackupPage() {
  const session = await requireSession("admin");
  const db = await getDb();
  const allowed = await isServerOwner(db, session);

  if (!allowed) {
    return (
      <div className="mx-auto max-w-4xl space-y-6">
        <PageHeader title="Backup & move" subtitle="Download everything on this server as one file, or move another server's data here." />
        <Callout tone="amber" title="Only the server owner can do this">
          A full backup holds every organization on this server and the key that unlocks saved account passwords, so only the owner of the
          first organization (the account made at first-time setup) can make or restore one.
        </Callout>
      </div>
    );
  }

  const [ready, status, exportFile, upload, orgs] = await Promise.all([updaterReady(), readMigrateStatus(), exportFileInfo(), uploadInfo(), organizationNames(db)]);

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <PageHeader
        title="Backup & move"
        subtitle="Download everything on this server as one encrypted file, and restore it on another server: the way to move from a test server to a live one with its own domain."
      />

      {!ready.ok && (
        <Callout tone="amber" title="One-time setup needed on the server">
          {ready.why}
        </Callout>
      )}

      <Mover ready={ready.ok} initial={{ status, exportFile, upload, log: "" }} organizations={orgs} />

      <Card>
        <CardTitle>Moving to a new server, step by step</CardTitle>
        <ol className="list-decimal space-y-2 pl-5 text-sm text-stone-700 dark:text-stone-300">
          <li>
            Point your domain&apos;s DNS (an A record) at the new server, then install Aura there with that domain:
            <pre className="mt-1 whitespace-pre-wrap break-all rounded-lg bg-stone-100 p-2 text-xs dark:bg-stone-800">
              curl -fsSL https://raw.githubusercontent.com/visezion/AURA-AI/main/install.sh | sudo bash -s -- --domain your-domain.com
            </pre>
          </li>
          <li>Open the new server, finish first-time setup with any password (the restore replaces that account), and update it to the same or a newer version than this one in Settings › Updates.</li>
          <li>
            Here: press <strong>Make backup</strong>, then <strong>Download</strong> with a passphrase. Tick &quot;Pause Aura on this server&quot; so the two
            servers do not both post.
          </li>
          <li>
            On the new server: Settings › Backup &amp; move › <strong>Restore</strong>. Choose the file, enter the passphrase and type REPLACE. Aura checks the
            file, saves a safety copy, swaps in the data and restarts. If anything fails, the new server goes back to how it was.
          </li>
          <li>Sign in on the new server with your usual email and password. Accounts, products, connections, posts, emails, pictures and videos are all there.</li>
          <li>Once the new server is working, switch the old one off. Some platforms (Google, Meta) need the new domain added to their app settings.</li>
        </ol>
        <p className="mt-3 text-xs text-stone-500 dark:text-stone-400">
          The file contains the database, the generated pictures and videos, and this server&apos;s secret key, which unlocks saved account passwords and
          keeps sent unsubscribe links working. It is encrypted with your passphrase (AES-256-GCM); without the passphrase it cannot be opened, and Aura
          cannot recover a forgotten one. Daily automatic backups continue separately.
        </p>
      </Card>
    </div>
  );
}
