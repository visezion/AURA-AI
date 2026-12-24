import { desc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import { ConfirmButton } from "@/components/client";
import { Pill, rowCls, tableCls, tableWrap, td, th } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnDanger, formatDateTime } from "@/components/ui";
import { getDb } from "@/db";
import { apiKeys } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { CreateKeyForm, RotateSecretForm } from "./CreateKeyForm";
import { revokeKeyAction } from "./actions";

export const metadata: Metadata = { title: "API keys" };
export const dynamic = "force-dynamic";

export default async function ApiKeysPage() {
  const s = await requireSession("admin");
  const db = await getDb();
  const keys = await db.select().from(apiKeys).where(eq(apiKeys.organizationId, s.organization.id)).orderBy(desc(apiKeys.createdAt));
  return (
    <>
      <PageHeader
        title="API keys"
        subtitle="Let your product report conversions, revenue and visits to AURA. Only a hash of each key is stored; keys and signing secrets are shown once when created."
      />
      <div className="space-y-6">
        <Card>
          <CardTitle>Create a key</CardTitle>
          <CreateKeyForm />
          <p className="mt-3 text-xs text-stone-500 dark:text-stone-400">See docs/REVENUE_API.md and docs/SDK.md for the request format, signing and the browser snippet.</p>
        </Card>
        <Card>
          <CardTitle>Keys</CardTitle>
          {keys.length === 0 ? (
            <Empty>No API keys yet.</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead>
                  <tr>
                    {["Name", "Prefix", "Scopes", "Signing", "Created", "Last used", "Status", ""].map((h) => (
                      <th key={h} className={th}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className={rowCls}>
                  {keys.map((k) => (
                    <tr key={k.id}>
                      <td className={td}>{k.name}</td>
                      <td className={`${td} font-mono`}>{k.prefix}…</td>
                      <td className={td}>{k.scopes.join(", ")}{k.prefix.startsWith("aura_pk_") && <span className="block text-xs text-stone-500">publishable</span>}</td>
                      <td className={td}>{k.signingSecret ? <Pill tone="green">Required</Pill> : <Pill tone="grey">Off</Pill>}</td>
                      <td className={td}>{formatDateTime(k.createdAt)}</td>
                      <td className={td}>{k.lastUsedAt ? formatDateTime(k.lastUsedAt) : "Never"}</td>
                      <td className={td}>{k.revokedAt ? <Pill tone="red">Revoked {formatDateTime(k.revokedAt)}</Pill> : <Pill tone="green">Active</Pill>}</td>
                      <td className={td}>
                        {!k.revokedAt && !k.prefix.startsWith("aura_pk_") && <RotateSecretForm keyId={k.id} />}
                        {!k.revokedAt && (
                          <form action={revokeKeyAction.bind(null, k.id)}>
                            <ConfirmButton className={btnDanger} message="Revoke this key? Anything using it will stop working.">
                              Revoke
                            </ConfirmButton>
                          </form>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
