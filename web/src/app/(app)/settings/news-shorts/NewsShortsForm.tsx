"use client";

import { useActionState } from "react";
import { btnPrimary, input, label } from "@/components/ui";
import { saveNewsShorts, type NewsShortsState } from "./actions";

export type NewsShortsFormValues = { enabled: boolean; channelName: string; channelPlaceholder: string; voice: string; voices: { id: string; label: string }[] };

function Msg({ state }: { state: NewsShortsState }) {
  if (!state) return null;
  return (
    <p role="status" className={`rounded-lg px-3 py-2 text-sm ${state.ok ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200" : "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200"}`}>
      {state.message}
    </p>
  );
}

export function NewsShortsForm({ initial, canEdit }: { initial: NewsShortsFormValues; canEdit: boolean }) {
  const [state, action, pending] = useActionState(saveNewsShorts, null);
  return (
    <form action={action}>
      <fieldset disabled={!canEdit || pending} className="space-y-5">
        <Msg state={state} />
        <label className="flex items-start gap-3">
          <input type="checkbox" name="enabled" defaultChecked={initial.enabled} className="mt-1 h-4 w-4 rounded border-stone-300 text-teal-700" />
          <span>
            <span className="block text-sm font-medium text-stone-900 dark:text-stone-100">Make narrated trending-news Shorts for YouTube</span>
            <span className="block text-sm text-stone-500 dark:text-stone-400">
              Starts at 5 a day and only grows (up to 20) while the videos get real views and none are removed. Each video covers a different story that several outlets report, in Aura&apos;s own words with the outlets named, checked against them, and read by a free voice that runs on your server.
            </span>
          </span>
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className={label} htmlFor="channelName">Name on the videos</label>
            <input id="channelName" name="channelName" className={input} maxLength={40} defaultValue={initial.channelName} placeholder={initial.channelPlaceholder} />
            <p className="mt-1 text-xs text-stone-500">Empty: your YouTube channel&apos;s name.</p>
          </div>
          <div>
            <label className={label} htmlFor="voice">Voice</label>
            <select id="voice" name="voice" className={input} defaultValue={initial.voice}>
              {initial.voices.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-stone-500">Kokoro, an open-source voice. Keeping one voice helps viewers recognise the channel.</p>
          </div>
        </div>
        <button type="submit" className={btnPrimary}>
          {pending ? "Saving…" : "Save"}
        </button>
      </fieldset>
    </form>
  );
}
