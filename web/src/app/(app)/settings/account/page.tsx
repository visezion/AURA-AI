import { Card, CardTitle, PageHeader } from "@/components/ui";
import { requireSession } from "@/server/auth";
import { PasswordForm } from "./PasswordForm";

export const metadata = { title: "Your account" };

export default async function AccountPage() {
  const s = await requireSession();
  return (
    <>
      <PageHeader title="Your account" subtitle={`${s.user.email} · ${s.role} of ${s.organization.name}`} />
      <Card>
        <CardTitle>Change password</CardTitle>
        <PasswordForm />
      </Card>
    </>
  );
}
