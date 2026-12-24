import { Card, CardTitle, PageHeader } from "@/components/ui";
import { getDb } from "@/db";
import { requireSession } from "@/server/auth";
import { listSessions, twoFactorStatus } from "@/server/auth-core";
import { revokeOneSession, signOutOtherSessions } from "./actions";
import { PasswordForm } from "./PasswordForm";
import { TwoFactorForm } from "./TwoFactorForm";

export const metadata = { title: "Your account" };

export default async function AccountPage() {
  const s = await requireSession();
  const db = await getDb();
  const tf = await twoFactorStatus(db, s.user.id);
  const active = await listSessions(db, s.user.id, s.sessionId);
  return (
    <>
      <PageHeader title="Your account" subtitle={`${s.user.email} · ${s.role} of ${s.organization.name}`} />
      <Card>
        <CardTitle>Change password</CardTitle>
        <PasswordForm />
      </Card>
      <Card>
        <CardTitle>Two-factor sign-in</CardTitle>
        <TwoFactorForm enabled={tf.enabled} recoveryCodesLeft={tf.recoveryCodesLeft} />
      </Card>
      <Card>
        <CardTitle>Active sessions</CardTitle>
        <p className="mb-3 text-sm text-neutral-500">
          Sessions end after 14 days, or after 7 days without use. Sign out any you do not recognise.
        </p>
        <ul className="divide-y divide-neutral-200 text-sm dark:divide-neutral-800">
          {active.map((x) => (
            <li key={x.id} className="flex items-center justify-between gap-4 py-2">
              <div>
                <div className="font-medium">
                  {describeAgent(x.userAgent)} {x.current ? <span className="text-xs text-emerald-600">(this session)</span> : null}
                </div>
                <div className="text-xs text-neutral-500">
                  Signed in {x.createdAt.toLocaleString()} · last active {x.lastSeenAt.toLocaleString()}
                </div>
              </div>
              {x.current ? null : (
                <form action={revokeOneSession.bind(null, x.id)}>
                  <button type="submit" className="text-xs text-red-600 underline">Sign out</button>
                </form>
              )}
            </li>
          ))}
        </ul>
        {active.length > 1 ? (
          <form action={signOutOtherSessions} className="mt-3">
            <button type="submit" className="text-sm text-red-600 underline">Sign out all other sessions</button>
          </form>
        ) : null}
      </Card>
    </>
  );
}

function describeAgent(ua: string): string {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}
