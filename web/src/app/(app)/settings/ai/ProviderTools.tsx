"use client";

import { useActionState } from "react";
import { btnPrimary, btnSecondary, input, label } from "@/components/ui";
import { addModel, testProvider } from "./actions";

export default function ProviderTools({ providerId, free }: { providerId: number; free: boolean }) {
  const [test, testAction, testing] = useActionState(testProvider.bind(null, providerId), null);
  const [added, addAction, adding] = useActionState(addModel.bind(null, providerId), null);
  const listId = `models-${providerId}`;
  return (
    <div className="space-y-4">
      <form action={testAction} className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={testing} className={btnSecondary}>
          {testing ? "Testing…" : "Test connection"}
        </button>
        {test && (
          <p role="status" className={`text-sm ${test.ok ? "text-emerald-700 dark:text-emerald-300" : "text-red-700 dark:text-red-300"}`}>
            {test.message}
          </p>
        )}
      </form>
      {test?.ok && test.models.length > 0 && (
        <p className="text-xs text-stone-500 dark:text-stone-400">
          Models found: {test.models.slice(0, 12).join(", ")}
          {test.models.length > 12 ? ` and ${test.models.length - 12} more` : ""}. Start typing in the model field to pick one.
        </p>
      )}
      <form action={addAction} className="grid gap-3 rounded-lg border border-stone-200 p-3 sm:grid-cols-3 dark:border-stone-800">
        <p className="text-sm font-medium sm:col-span-3">Add a model</p>
        <div>
          <label htmlFor={`m-id-${providerId}`} className={label}>
            Model id
          </label>
          <input id={`m-id-${providerId}`} name="model" required list={listId} maxLength={200} className={input} />
          <datalist id={listId}>{test?.models.map((m) => <option key={m} value={m} />)}</datalist>
        </div>
        <div>
          <label htmlFor={`m-label-${providerId}`} className={label}>
            Label
          </label>
          <input id={`m-label-${providerId}`} name="label" maxLength={80} className={input} />
        </div>
        <div>
          <label htmlFor={`m-max-${providerId}`} className={label}>
            Max output tokens
          </label>
          <input id={`m-max-${providerId}`} name="maxOutputTokens" type="number" min={16} defaultValue={2000} className={input} />
        </div>
        <div>
          <label htmlFor={`m-in-${providerId}`} className={label}>
            Input price (USD per 1M tokens)
          </label>
          <input id={`m-in-${providerId}`} name="inputPrice" type="number" min={0} step="any" defaultValue={0} className={input} />
        </div>
        <div>
          <label htmlFor={`m-out-${providerId}`} className={label}>
            Output price (USD per 1M tokens)
          </label>
          <input id={`m-out-${providerId}`} name="outputPrice" type="number" min={0} step="any" defaultValue={0} className={input} />
        </div>
        <div className="flex items-end">
          <button type="submit" disabled={adding} className={btnPrimary}>
            {adding ? "Adding…" : "Add model"}
          </button>
        </div>
        <p className="text-xs text-stone-500 sm:col-span-3 dark:text-stone-400">
          Copy prices from the provider&apos;s official price page; paid models without prices are never called.
          {free && " This provider is marked free, so prices can stay at 0."}
        </p>
        {added && (
          <p role="status" className={`text-sm sm:col-span-3 ${added.ok ? "text-emerald-700 dark:text-emerald-300" : "text-red-700 dark:text-red-300"}`}>
            {added.message}
          </p>
        )}
      </form>
    </div>
  );
}
