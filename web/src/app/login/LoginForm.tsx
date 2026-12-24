"use client";

import { useActionState } from "react";
import { btnPrimary, input, label } from "@/components/ui";
import { cancelMfa, signIn, verifyCode } from "./actions";

const alertCls = "rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200";

function CodeForm() {
  const [state, action, pending] = useActionState(verifyCode, null);
  return (
    <form action={action} className="space-y-4">
      {state?.error && (
        <p role="alert" className={alertCls}>
          {state.error}
        </p>
      )}
      <p className="text-sm text-stone-600 dark:text-stone-300">
        Enter the 6-digit code from your authenticator app, or one of your recovery codes.
      </p>
      <div>
        <label htmlFor="code" className={label}>
          Code
        </label>
        <input id="code" name="code" type="text" required autoFocus autoComplete="one-time-code" maxLength={40} className={input} />
      </div>
      <button type="submit" disabled={pending} className={`${btnPrimary} w-full`}>
        {pending ? "Checking…" : "Verify and sign in"}
      </button>
      <button type="submit" formAction={cancelMfa} formNoValidate className="w-full text-center text-sm text-stone-500 underline">
        Use a different account
      </button>
    </form>
  );
}

export default function LoginForm() {
  const [state, action, pending] = useActionState(signIn, null);
  if (state?.step === "code") return <CodeForm />;
  return (
    <form action={action} className="space-y-4">
      {state?.error && (
        <p role="alert" className={alertCls}>
          {state.error}
        </p>
      )}
      <div>
        <label htmlFor="email" className={label}>
          Email
        </label>
        <input id="email" name="email" type="email" required autoComplete="username" defaultValue={state?.email} className={input} />
      </div>
      <div>
        <label htmlFor="password" className={label}>
          Password
        </label>
        <input id="password" name="password" type="password" required autoComplete="current-password" className={input} />
      </div>
      <button type="submit" disabled={pending} className={`${btnPrimary} w-full`}>
        {pending ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}
