"use client";

import { useActionState } from "react";
import { btnPrimary, input, label } from "@/components/ui";
import { createOwner } from "./actions";

export default function SetupForm() {
  const [state, action, pending] = useActionState(createOwner, null);
  const v = state?.values;
  return (
    <form action={action} className="space-y-4">
      {state?.error && (
        <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
          {state.error}
        </p>
      )}
      <div>
        <label htmlFor="token" className={label}>
          Setup token
        </label>
        <input id="token" name="token" type="password" required autoComplete="off" className={input} aria-describedby="token-help" />
        <p id="token-help" className="mt-1 text-xs text-stone-500 dark:text-stone-400">
          Printed in the server log when AURA starts. It proves you control this installation.
        </p>
      </div>
      <div>
        <label htmlFor="organizationName" className={label}>
          Organization name
        </label>
        <input id="organizationName" name="organizationName" required maxLength={120} defaultValue={v?.organizationName} className={input} />
      </div>
      <div>
        <label htmlFor="name" className={label}>
          Your name
        </label>
        <input id="name" name="name" required maxLength={120} autoComplete="name" defaultValue={v?.name} className={input} />
      </div>
      <div>
        <label htmlFor="email" className={label}>
          Email
        </label>
        <input id="email" name="email" type="email" required autoComplete="username" defaultValue={v?.email} className={input} />
      </div>
      <div>
        <label htmlFor="password" className={label}>
          Password
        </label>
        <input id="password" name="password" type="password" required minLength={12} autoComplete="new-password" className={input} aria-describedby="pw-help" />
        <p id="pw-help" className="mt-1 text-xs text-stone-500 dark:text-stone-400">
          At least 12 characters, mixing letters with numbers or symbols.
        </p>
      </div>
      <div>
        <label htmlFor="confirm" className={label}>
          Confirm password
        </label>
        <input id="confirm" name="confirm" type="password" required minLength={12} autoComplete="new-password" className={input} />
      </div>
      <button type="submit" disabled={pending} className={`${btnPrimary} w-full`}>
        {pending ? "Creating…" : "Create owner account"}
      </button>
    </form>
  );
}
