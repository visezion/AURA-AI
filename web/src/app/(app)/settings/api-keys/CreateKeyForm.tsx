"use client";

import { useActionState } from "react";
import { CopyButton } from "@/components/client";
import { btnPrimary, btnSecondary, input, label } from "@/components/ui";
import { createKeyAction } from "./actions";

export function CreateKeyForm() {
  const [state, action, pending] = useActionState(createKeyAction, null);
  return (
    <div className="space-y-3">
      <form action={action} className="flex flex-wrap items-end gap-3">
        <div className="min-w-60 flex-1">
          <label htmlFor="key-name" className={label}>
            Key name
          </label>
          <input id="key-name" name="name" required maxLength={80} placeholder="e.g. Billing webhook" className={input} />
        </div>
        <button type="submit" disabled={pending} className={btnPrimary}>
          {pending ? "Creating…" : "Create key (conversions:write)"}
        </button>
      </form>
      {state && !state.ok && <p className="text-sm text-red-700 dark:text-red-400">{state.message}</p>}
      {state?.ok && state.key && (
        <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm dark:border-amber-800 dark:bg-amber-950">
          <p className="font-medium text-amber-900 dark:text-amber-200">{state.message}</p>
          <p className="mt-1 text-amber-800 dark:text-amber-300">Store it in your product&apos;s secret manager. Never put it in client-side code or source control.</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <code className="break-all rounded bg-white px-2 py-1 font-mono text-xs dark:bg-stone-900">{state.key}</code>
            <CopyButton text={state.key} className={btnSecondary} />
          </div>
        </div>
      )}
    </div>
  );
}
