import { eq } from "drizzle-orm";
import type { Metadata } from "next";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { Pill, td, th, tableCls, tableWrap, rowCls, type Tone } from "@/components/cc";
import { Card, CardTitle, PageHeader, btnDanger, btnSecondary, input } from "@/components/ui";
import { getDb } from "@/db";
import { POLICY_CATEGORIES, orgPolicies } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { DEFAULT_POLICY, LIMITED_CATEGORIES, hardFloor, stricter, type PolicyDecision } from "@/server/autonomy/authorize";
import { autonomyLabel, autonomyOf } from "@/server/policy";
import { resetPolicies, savePolicy } from "./actions";

export const metadata: Metadata = { title: "Policies" };
export const dynamic = "force-dynamic";

const TONE: Record<PolicyDecision, Tone> = { allow: "green", approval: "amber", deny: "red" };
const LABEL: Record<PolicyDecision, string> = { allow: "Allow", approval: "Needs approval", deny: "Deny" };

export default async function PoliciesPage() {
  const s = await requireSession("owner");
  const org = s.organization;
  const db = await getDb();
  const rows = await db.select().from(orgPolicies).where(eq(orgPolicies.organizationId, org.id));
  const level = autonomyOf(org);
  const byCat = new Map(rows.map((r) => [r.category, r]));

  return (
    <>
      <PageHeader
        title="Policies"
        subtitle={`What AURA may do without asking. Autonomy level ${level} (${autonomyLabel(level)}) sets the defaults; an override here replaces the default for one category. Only an owner can change this.`}
        action={
          rows.length > 0 ? (
            <form action={resetPolicies}>
              <ConfirmButton className={btnDanger} message="Remove all overrides and use the level defaults?">
                Reset all to defaults
              </ConfirmButton>
            </form>
          ) : undefined
        }
      />
      <Card>
        <CardTitle>Policy by category</CardTitle>
        <div className={tableWrap}>
          <table className={tableCls}>
            <caption className="sr-only">Policy for each category of autonomous action</caption>
            <thead>
              <tr>
                <th scope="col" className={th}>Category</th>
                <th scope="col" className={th}>Level default</th>
                <th scope="col" className={th}>Override</th>
                <th scope="col" className={th}>Per day</th>
                <th scope="col" className={th}><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className={rowCls}>
              {POLICY_CATEGORIES.map((cat) => {
                const def = DEFAULT_POLICY[cat][level - 1]!;
                const row = byCat.get(cat);
                const floor = hardFloor(org, cat);
                const limited = LIMITED_CATEGORIES.includes(cat);
                const perDay = row && typeof row.limits.perDay === "number" ? String(row.limits.perDay) : "";
                const formId = `p-${cat}`;
                const current = (row?.decision ?? def) as PolicyDecision;
                return (
                  <tr key={cat}>
                    <td className={td}>
                      <strong>{cat.replace(/_/g, " ")}</strong>
                      {floor && <p className="text-xs text-stone-500">Locked: {floor.reason}</p>}
                    </td>
                    <td className={td}><Pill tone={TONE[def]}>{LABEL[def]}</Pill></td>
                    <td className={td}>
                      <select form={formId} name="decision" defaultValue={current} className={input} aria-label={`Policy for ${cat}`}>
                        {(["allow", "approval", "deny"] as const).map((d) => {
                          const locked = floor ? stricter(d, floor.floor) !== d : false;
                          return (
                            <option key={d} value={d} disabled={locked}>
                              {LABEL[d]}{locked ? " (locked)" : ""}
                            </option>
                          );
                        })}
                      </select>
                    </td>
                    <td className={td}>
                      {limited ? (
                        <input form={formId} name="perDay" type="number" min={0} max={1000} defaultValue={perDay} placeholder="no limit" className={`${input} w-28`} aria-label={`Daily limit for ${cat}`} />
                      ) : (
                        <span className="text-stone-400">n/a</span>
                      )}
                    </td>
                    <td className={td}>
                      <form id={formId} action={savePolicy} className="inline">
                        <input type="hidden" name="category" value={cat} />
                        <SubmitButton className={btnSecondary} pendingText="Saving…">Save</SubmitButton>
                      </form>
                      {row && (
                        <form action={resetPolicies} className="ml-2 inline">
                          <input type="hidden" name="category" value={cat} />
                          <SubmitButton className={btnDanger} pendingText="…">Reset</SubmitButton>
                        </form>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-xs text-stone-500">
          Locked cells are hard rules: spending is denied in zero-budget mode, new external permissions always need approval, and outreach needs approval below autonomy level 5.
          A daily limit counts the actions AURA completed today (UTC); once reached, further ones are denied until tomorrow. Emergency stop and pause override everything.
        </p>
      </Card>
    </>
  );
}
