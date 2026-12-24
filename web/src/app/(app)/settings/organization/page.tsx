import { asc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { Card, CardTitle, PageHeader, btnDanger, btnSecondary, formatDateTime, input } from "@/components/ui";
import { getDb } from "@/db";
import { ROLES, memberships, users } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { effectiveWeights } from "@/server/scoring";
import { AutonomyForm, InviteForm, ModeForm, TimezoneForm, WeightsForm, ZeroBudgetForm } from "./OrgForms";
import { changeRole, removeMember } from "./actions";

export const metadata: Metadata = { title: "Organization" };
export const dynamic = "force-dynamic";

export default async function OrganizationPage() {
  const s = await requireSession("viewer");
  const org = s.organization;
  const canAdmin = hasRole(s.role, "admin");
  const isOwner = s.role === "owner";
  const db = await getDb();
  const members = await db
    .select({ id: users.id, email: users.email, name: users.name, role: memberships.role, lastLoginAt: users.lastLoginAt })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.organizationId, org.id))
    .orderBy(asc(users.email));

  return (
    <>
      <PageHeader title={org.name} subtitle="Operating mode, time zone and the people who can use this workspace." />
      <div className="space-y-6">
        <Card>
          <CardTitle>Operating mode</CardTitle>
          {canAdmin ? (
            <ModeForm current={org.mode} orgName={org.name} />
          ) : (
            <p className="text-sm text-stone-600 dark:text-stone-300">
              The mode is <strong>{org.mode.replace("_", " ")}</strong>. Only owners and admins can change it.
            </p>
          )}
        </Card>

        <Card>
          <CardTitle>Autonomy level</CardTitle>
          <AutonomyForm current={org.autonomyLevel} mode={org.mode} canEdit={isOwner} />
        </Card>

        <Card>
          <CardTitle>Zero-budget mode</CardTitle>
          <ZeroBudgetForm current={org.zeroBudget} canEdit={isOwner} />
        </Card>

        <Card>
          <CardTitle>Opportunity scoring weights</CardTitle>
          <WeightsForm current={effectiveWeights(org)} canEdit={canAdmin} />
        </Card>

        <Card>
          <CardTitle>Time zone</CardTitle>
          {canAdmin ? <TimezoneForm current={org.timezone} /> : <p className="text-sm">{org.timezone}</p>}
        </Card>

        <Card>
          <CardTitle>Members ({members.length})</CardTitle>
          <ul className="divide-y divide-stone-100 dark:divide-stone-800">
            {members.map((m) => {
              const self = m.id === s.user.id;
              const locked = !canAdmin || (m.role === "owner" && !isOwner);
              return (
                <li key={m.id} className="flex flex-wrap items-center gap-3 py-3 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">
                      {m.name || m.email} {self && <span className="text-xs text-stone-500">(you)</span>}
                    </p>
                    <p className="text-xs text-stone-500 dark:text-stone-400">
                      {m.email} · {m.lastLoginAt ? `Last sign-in ${formatDateTime(m.lastLoginAt)}` : "Never signed in"}
                    </p>
                  </div>
                  {locked ? (
                    <span className="rounded-full bg-stone-100 px-2 py-0.5 text-xs font-medium dark:bg-stone-800">{m.role}</span>
                  ) : (
                    <>
                      <form action={changeRole.bind(null, m.id)} className="flex items-center gap-2">
                        <label className="sr-only" htmlFor={`role-${m.id}`}>
                          Role for {m.email}
                        </label>
                        <select id={`role-${m.id}`} name="role" defaultValue={m.role} className={`${input} w-auto py-1.5`}>
                          {ROLES.filter((r) => isOwner || r !== "owner").map((r) => (
                            <option key={r} value={r}>
                              {r}
                            </option>
                          ))}
                        </select>
                        <SubmitButton className={btnSecondary}>Change</SubmitButton>
                      </form>
                      <form action={removeMember.bind(null, m.id)}>
                        <ConfirmButton className={btnDanger} message={`Remove ${m.email} from ${org.name}?`}>
                          Remove
                        </ConfirmButton>
                      </form>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>

        {canAdmin && (
          <Card>
            <CardTitle>Add a member</CardTitle>
            <InviteForm isOwner={isOwner} />
          </Card>
        )}
      </div>
    </>
  );
}
