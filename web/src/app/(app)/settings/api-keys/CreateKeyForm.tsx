"use client";

import { useActionState, useState } from "react";
import { CopyButton } from "@/components/client";
import { btnPrimary, btnSecondary, input, label } from "@/components/ui";
import { createKeyAction, rotateSecretAction, type KeyState } from "./actions";

export function SecretNotice({ state }: { state: KeyState }) {
  if (!state) return null;
  if (!state.ok) return <p className="text-sm text-red-700 dark:text-red-400">{state.message}</p>;
  return (
    <div role="status" className="space-y-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm dark:border-amber-800 dark:bg-amber-950">
      <p className="font-medium text-amber-900 dark:text-amber-200">{state.message}</p>
      {state.key && (
        <div className="flex flex-wrap items-center gap-2">
          <code className="break-all rounded bg-white px-2 py-1 font-mono text-xs dark:bg-stone-900">{state.key}</code>
          <CopyButton text={state.key} className={btnSecondary} />
        </div>
      )}
      {state.signingSecret && (
        <div>
          <p className="text-amber-800 dark:text-amber-300">Signing secret (HMAC-SHA256). Keep it on your server only:</p>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <code className="break-all rounded bg-white px-2 py-1 font-mono text-xs dark:bg-stone-900">{state.signingSecret}</code>
            <CopyButton text={state.signingSecret} className={btnSecondary} />
          </div>
        </div>
      )}
    </div>
  );
}

export function CreateKeyForm() {
  const [state, action, pending] = useActionState(createKeyAction, null);
  const [publishable, setPublishable] = useState(false);
  return (
    <div className="space-y-3">
      <form action={action} className="space-y-3">
        <div className="min-w-60 max-w-md">
          <label htmlFor="key-name" className={label}>Key name</label>
          <input id="key-name" name="name" required maxLength={80} placeholder="e.g. Billing webhook" className={input} />
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="publishable" checked={publishable} onChange={(e) => setPublishable(e.target.checked)} />
          Publishable key (events:visit only, safe to embed in your web page, can only count visits)
        </label>
        {!publishable && (
          <fieldset className="space-y-1 text-sm">
            <legend className="font-medium">Scopes</legend>
            <label className="flex items-center gap-2"><input type="checkbox" name="scope:conversions:write" defaultChecked /> conversions:write (POST /api/v1/conversions)</label>
            <label className="flex items-center gap-2"><input type="checkbox" name="scope:events:write" defaultChecked /> events:write (POST /api/v1/events, batches and visits)</label>
            <label className="mt-2 flex items-center gap-2"><input type="checkbox" name="signing" defaultChecked /> Generate a signing secret (every request must carry a valid X-Aura-Signature; events are then stored as verified)</label>
          </fieldset>
        )}
        <button type="submit" disabled={pending} className={btnPrimary}>{pending ? "Creating…" : "Create key"}</button>
      </form>
      <SecretNotice state={state} />
    </div>
  );
}

export function RotateSecretForm({ keyId }: { keyId: number }) {
  const [state, action, pending] = useActionState(rotateSecretAction, null);
  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="keyId" value={keyId} />
      <button type="submit" disabled={pending} className={btnSecondary}>{pending ? "…" : "New signing secret"}</button>
      <SecretNotice state={state} />
    </form>
  );
}
