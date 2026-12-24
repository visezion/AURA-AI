"use client";

import { useActionState } from "react";
import { btnSecondary, input, label } from "@/components/ui";
import { setRetentionAction } from "./actions";

export function RetentionForm({ days }: { days: number }) {
  const [state, action, pending] = useActionState(setRetentionAction, null);
  return (
    <form action={action} className="flex flex-wrap items-end gap-3">
      <div>
        <label htmlFor="ret-days" className={label}>Keep data for (days)</label>
        <input id="ret-days" name="days" type="number" min={30} max={1825} defaultValue={days} required className={input} />
      </div>
      <button type="submit" disabled={pending} className={btnSecondary}>{pending ? "Saving…" : "Save"}</button>
      {state && <p role="status" className={`text-sm ${state.ok ? "text-teal-700 dark:text-teal-400" : "text-red-700 dark:text-red-400"}`}>{state.message}</p>}
    </form>
  );
}
