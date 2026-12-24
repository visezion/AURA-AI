"use client";

import { useActionState } from "react";
import { confirmTwoFactor, disableTwoFactor, startTwoFactor } from "./actions";

const field =
  "w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-900 shadow-sm outline-none focus:border-teal-600 focus:ring-2 focus:ring-teal-600/20 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100";
const label = "mb-1 block text-sm font-medium text-stone-700 dark:text-stone-300";
const btn =
  "inline-flex items-center rounded-lg bg-teal-700 px-3.5 py-2 text-sm font-medium text-white hover:bg-teal-800 disabled:opacity-60";
const msgCls = (ok?: boolean) => `text-sm ${ok ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400"}`;

export function TwoFactorForm({ enabled, recoveryCodesLeft }: { enabled: boolean; recoveryCodesLeft: number }) {
  const [start, startAction, starting] = useActionState(startTwoFactor, null);
  const [confirm, confirmAction, confirming] = useActionState(confirmTwoFactor, null);
  const [disable, disableAction, disabling] = useActionState(disableTwoFactor, null);

  if (enabled && confirm?.recoveryCodes) {
    return (
      <div className="max-w-md space-y-3">
        <p className={msgCls(true)}>{confirm.message}</p>
        <p className="text-sm text-stone-700 dark:text-stone-300">
          Save these recovery codes somewhere safe. Each works once if you lose your phone. They are shown only now.
        </p>
        <ul className="grid grid-cols-2 gap-1 rounded-lg bg-stone-100 p-3 font-mono text-sm dark:bg-stone-800">
          {confirm.recoveryCodes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      </div>
    );
  }

  if (enabled) {
    return (
      <form action={disableAction} className="max-w-md space-y-4">
        <p className="text-sm text-stone-700 dark:text-stone-300">
          Two-factor sign-in is on. {recoveryCodesLeft} recovery code{recoveryCodesLeft === 1 ? "" : "s"} left.
        </p>
        <div>
          <label htmlFor="tf-pw" className={label}>
            Password
          </label>
          <input id="tf-pw" name="password" type="password" autoComplete="current-password" required className={field} />
        </div>
        <div>
          <label htmlFor="tf-off-code" className={label}>
            Current code (or a recovery code)
          </label>
          <input id="tf-off-code" name="code" type="text" autoComplete="one-time-code" required maxLength={40} className={field} />
        </div>
        <button type="submit" disabled={disabling} className={btn}>
          {disabling ? "Turning off…" : "Turn off two-factor"}
        </button>
        <p aria-live="polite" className={msgCls(disable?.ok)}>
          {disable?.message}
        </p>
      </form>
    );
  }

  if (start?.secret && !disable?.ok) {
    return (
      <form action={confirmAction} className="max-w-md space-y-4">
        <p className="text-sm text-stone-700 dark:text-stone-300">
          In your authenticator app choose &ldquo;Enter a setup key&rdquo; (or paste the link below, which most apps accept), then type the 6-digit code it shows.
        </p>
        <div>
          <span className={label}>Setup key</span>
          <code className="block break-all rounded-lg bg-stone-100 px-3 py-2 font-mono text-sm dark:bg-stone-800">{start.secret}</code>
        </div>
        <div>
          <span className={label}>Link</span>
          <code className="block break-all rounded-lg bg-stone-100 px-3 py-2 font-mono text-xs dark:bg-stone-800">{start.uri}</code>
        </div>
        <div>
          <label htmlFor="tf-code" className={label}>
            6-digit code
          </label>
          <input id="tf-code" name="code" inputMode="numeric" pattern="[0-9 ]*" autoComplete="one-time-code" required maxLength={10} className={field} />
        </div>
        <button type="submit" disabled={confirming} className={btn}>
          {confirming ? "Checking…" : "Turn on two-factor"}
        </button>
        <p aria-live="polite" className={msgCls(confirm?.ok)}>
          {confirm?.message}
        </p>
      </form>
    );
  }

  return (
    <form action={startAction} className="max-w-md space-y-3">
      <p className="text-sm text-stone-700 dark:text-stone-300">
        Ask for a code from an authenticator app each time you sign in, so a stolen password alone is not enough.
      </p>
      {disable?.ok && <p className={msgCls(true)}>{disable.message}</p>}
      <button type="submit" disabled={starting} className={btn}>
        {starting ? "Preparing…" : "Set up two-factor"}
      </button>
      <p aria-live="polite" className={msgCls(start?.ok)}>
        {start?.message}
      </p>
    </form>
  );
}
