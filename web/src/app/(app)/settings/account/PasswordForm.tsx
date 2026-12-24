"use client";

import { useActionState } from "react";
import { changePassword } from "./actions";

const field =
  "w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-900 shadow-sm outline-none focus:border-teal-600 focus:ring-2 focus:ring-teal-600/20 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100";
const label = "mb-1 block text-sm font-medium text-stone-700 dark:text-stone-300";

export function PasswordForm() {
  const [state, action, pending] = useActionState(changePassword, null);
  return (
    <form action={action} className="max-w-md space-y-4">
      <div>
        <label htmlFor="pw-current" className={label}>
          Current password
        </label>
        <input id="pw-current" name="current" type="password" autoComplete="current-password" required className={field} />
      </div>
      <div>
        <label htmlFor="pw-next" className={label}>
          New password
        </label>
        <input id="pw-next" name="next" type="password" autoComplete="new-password" minLength={12} required className={field} />
        <p className="mt-1 text-xs text-stone-500">At least 12 characters, mixing letters with numbers or symbols.</p>
      </div>
      <div>
        <label htmlFor="pw-confirm" className={label}>
          Confirm new password
        </label>
        <input id="pw-confirm" name="confirm" type="password" autoComplete="new-password" required className={field} />
      </div>
      <button
        type="submit"
        disabled={pending}
        className="inline-flex items-center rounded-lg bg-teal-700 px-3.5 py-2 text-sm font-medium text-white hover:bg-teal-800 disabled:opacity-60"
      >
        {pending ? "Saving…" : "Change password"}
      </button>
      <p aria-live="polite" className={`text-sm ${state?.ok ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400"}`}>
        {state?.message}
      </p>
    </form>
  );
}
