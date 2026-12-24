import { Card, CardTitle, PageHeader } from "@/components/ui";
import { getDb } from "@/db";
import { requireSession } from "@/server/auth";
import { twoFactorStatus } from "@/server/auth-core";
import { PasswordForm } from "./PasswordForm";
import { TwoFactorForm } from "./TwoFactorForm";

export const metadata = { title: "Your account" };

export default async function AccountPage() {
  const s = await requireSession();
  const tf = await twoFactorStatus(await getDb(), s.user.id);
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
    </>
  );
}
