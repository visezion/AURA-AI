"use client";

import { useActionState, useState } from "react";
import { CopyButton } from "@/components/client";
import { btnPrimary, btnSecondary, input, label } from "@/components/ui";
import { MODES, ROLES, type Mode } from "@/db/schema";
import { inviteMember, setMode, setTimezone, type OrgState } from "./actions";

const MODE_INFO: Record<Mode, { title: string; text: string }> = {
  safe_test: {
    title: "Safe testing (default)",
    text: "The full workflow runs, but nothing leaves the system. Posts and emails are simulated and clearly marked.",
  },
  manual: { title: "Manual", text: "AI drafts; people do everything else, including posting." },
  assisted: { title: "Assisted", text: "AI prepares actions; a person approves each one before it happens." },
  autonomous: {
    title: "Autonomous",
    text: "AI acts on its own within your policies, budget and approvals rules. Use only when you trust the setup.",
  },
};

function Msg({ state }: { state: OrgState }) {
  if (!state) return null;
  return (
    <p role="status" className={`rounded-lg px-3 py-2 text-sm ${state.ok ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200" : "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200"}`}>
      {state.message}
    </p>
  );
}

export function ModeForm({ current, orgName }: { current: Mode; orgName: string }) {
  const [state, action, pending] = useActionState(setMode, null);
  const [mode, setSel] = useState<Mode>(current);
  return (
    <form action={action} className="space-y-3">
      <Msg state={state} />
      <fieldset className="space-y-2">
        <legend className="sr-only">Operating mode</legend>
        {MODES.map((m) => (
          <label key={m} className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm ${mode === m ? "border-teal-600 bg-teal-50/50 dark:bg-teal-950/30" : "border-stone-200 dark:border-stone-800"}`}>
            <input type="radio" name="mode" value={m} checked={mode === m} onChange={() => setSel(m)} className="mt-1 accent-teal-700" />
            <span>
              <span className="font-medium">{MODE_INFO[m].title}</span>
              {m === current && <span className="ml-2 text-xs text-teal-700 dark:text-teal-300">Current</span>}
              <span className="block text-stone-600 dark:text-stone-400">{MODE_INFO[m].text}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {mode === "autonomous" && current !== "autonomous" && (
        <div>
          <label htmlFor="confirm-name" className={label}>
            Type <strong>{orgName}</strong> to confirm
          </label>
          <input id="confirm-name" name="confirmName" autoComplete="off" className={input} />
        </div>
      )}
      <button type="submit" disabled={pending || mode === current} className={btnPrimary}>
        {pending ? "Saving…" : "Change mode"}
      </button>
    </form>
  );
}

export function TimezoneForm({ current }: { current: string }) {
  const [state, action, pending] = useActionState(setTimezone, null);
  return (
    <form action={action} className="space-y-3">
      <Msg state={state} />
      <div>
        <label htmlFor="tz" className={label}>
          Time zone
        </label>
        <input id="tz" name="timezone" defaultValue={current} placeholder="Europe/London" className={input} />
      </div>
      <button type="submit" disabled={pending} className={btnSecondary}>
        Save time zone
      </button>
    </form>
  );
}

export function InviteForm({ isOwner }: { isOwner: boolean }) {
  const [state, action, pending] = useActionState(inviteMember, null);
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-3">
      <div className="sm:col-span-3">
        <Msg state={state} />
        {state?.tempPassword && (
          <div className="mt-2 flex flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 dark:border-amber-800 dark:bg-amber-950">
            <code className="select-all text-sm font-semibold">{state.tempPassword}</code>
            <CopyButton text={state.tempPassword} className={btnSecondary} />
            <span className="text-xs text-amber-900 dark:text-amber-200">Not shown again. They should change it after signing in.</span>
          </div>
        )}
      </div>
      <div>
        <label htmlFor="i-email" className={label}>
          Email
        </label>
        <input id="i-email" name="email" type="email" required className={input} />
      </div>
      <div>
        <label htmlFor="i-name" className={label}>
          Name
        </label>
        <input id="i-name" name="name" maxLength={120} className={input} />
      </div>
      <div>
        <label htmlFor="i-role" className={label}>
          Role
        </label>
        <select id="i-role" name="role" defaultValue="editor" className={input}>
          {ROLES.filter((r) => isOwner || r !== "owner").map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </div>
      <div className="sm:col-span-3">
        <button type="submit" disabled={pending} className={btnPrimary}>
          {pending ? "Creating…" : "Add member"}
        </button>
      </div>
    </form>
  );
}
