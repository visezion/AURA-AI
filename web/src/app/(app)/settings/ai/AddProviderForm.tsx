"use client";

import { useActionState, useState } from "react";
import { btnPrimary, input, label } from "@/components/ui";
import { PROVIDER_KINDS, type ProviderKind } from "@/db/schema";
import { addProvider } from "./actions";

const HINTS: Record<ProviderKind, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  ollama: "http://localhost:11434",
  openai_compatible: "https://your-provider.example/v1",
};
const KIND_LABEL: Record<ProviderKind, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  ollama: "Ollama (local)",
  openai_compatible: "OpenAI-compatible",
};

export default function AddProviderForm() {
  const [state, action, pending] = useActionState(addProvider, null);
  const [kind, setKind] = useState<ProviderKind>("openai");
  const [billing, setBilling] = useState<"paid" | "free">("paid");
  return (
    <form
      action={action}
      className="grid gap-4 sm:grid-cols-2"
    >
      {state && (
        <p role="status" className={`sm:col-span-2 rounded-lg px-3 py-2 text-sm ${state.ok ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200" : "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200"}`}>
          {state.message}
        </p>
      )}
      <div>
        <label htmlFor="p-kind" className={label}>
          Provider type
        </label>
        <select
          id="p-kind"
          name="kind"
          className={input}
          value={kind}
          onChange={(e) => {
            const k = e.target.value as ProviderKind;
            setKind(k);
            setBilling(k === "ollama" ? "free" : "paid");
          }}
        >
          {PROVIDER_KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor="p-name" className={label}>
          Name
        </label>
        <input id="p-name" name="name" required maxLength={80} className={input} placeholder={KIND_LABEL[kind]} />
      </div>
      <div className="sm:col-span-2">
        <label htmlFor="p-url" className={label}>
          Base URL
        </label>
        <input id="p-url" name="baseUrl" type="url" className={input} placeholder={HINTS[kind]} key={kind} />
        <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">
          Leave empty to use {HINTS[kind]}.
        </p>
      </div>
      <div className="sm:col-span-2">
        <label htmlFor="p-key" className={label}>
          API key {kind === "ollama" && <span className="font-normal text-stone-400">(not needed for local Ollama)</span>}
        </label>
        <input id="p-key" name="apiKey" type="password" autoComplete="off" className={input} />
        <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">Stored encrypted. It is never shown again.</p>
      </div>
      <fieldset className="sm:col-span-2">
        <legend className={label}>Billing</legend>
        <div className="flex flex-wrap gap-5 text-sm text-stone-700 dark:text-stone-300">
          <label className="inline-flex items-center gap-2">
            <input type="radio" name="billing" value="paid" checked={billing === "paid"} onChange={() => setBilling("paid")} className="accent-teal-700" />
            Paid (charges per call)
          </label>
          <label className="inline-flex items-center gap-2">
            <input type="radio" name="billing" value="free" checked={billing === "free"} onChange={() => setBilling("free")} className="accent-teal-700" />
            Free
          </label>
        </div>
        {billing === "free" && (
          <label className="mt-2 flex items-start gap-2 text-sm text-stone-700 dark:text-stone-300">
            <input type="checkbox" name="freeConfirm" defaultChecked={kind === "ollama"} key={kind} className="mt-0.5 size-4 accent-teal-700" />
            I confirm this provider does not charge per call.
          </label>
        )}
      </fieldset>
      <div>
        <label htmlFor="p-timeout" className={label}>
          Timeout (seconds)
        </label>
        <input id="p-timeout" name="timeoutSeconds" type="number" min={5} max={300} defaultValue={60} className={input} />
      </div>
      <div>
        <label htmlFor="p-retries" className={label}>
          Max retries
        </label>
        <input id="p-retries" name="maxRetries" type="number" min={0} max={5} defaultValue={2} className={input} />
      </div>
      <div className="sm:col-span-2">
        <button type="submit" disabled={pending} className={btnPrimary}>
          {pending ? "Adding…" : "Add provider"}
        </button>
      </div>
    </form>
  );
}
