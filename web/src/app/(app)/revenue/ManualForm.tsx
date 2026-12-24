"use client";

import { useActionState } from "react";
import { btnPrimary, input, label } from "@/components/ui";
import { recordManualConversion } from "./actions";

const KINDS = ["signup", "trial", "purchase", "subscription", "renewal", "refund", "custom"];

export function ManualForm({ products }: { products: { id: number; name: string }[] }) {
  const [state, action, pending] = useActionState(recordManualConversion, null);
  const today = new Date().toISOString().slice(0, 10);
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-3">
      <div>
        <label className={label} htmlFor="m-product">Product</label>
        <select id="m-product" name="productId" required className={input}>
          {products.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
      </div>
      <div>
        <label className={label} htmlFor="m-kind">Kind</label>
        <select id="m-kind" name="kind" className={input} defaultValue="purchase">
          {KINDS.map((k) => (
            <option key={k} value={k}>{k}</option>
          ))}
        </select>
      </div>
      <div>
        <label className={label} htmlFor="m-date">Date</label>
        <input id="m-date" name="date" type="date" required defaultValue={today} max={today} className={input} />
      </div>
      <div>
        <label className={label} htmlFor="m-amount">Amount (positive; refunds are subtracted)</label>
        <input id="m-amount" name="amount" type="number" step="0.01" min="0" placeholder="0" className={input} />
      </div>
      <div>
        <label className={label} htmlFor="m-currency">Currency</label>
        <input id="m-currency" name="currency" defaultValue="USD" maxLength={3} className={input} />
      </div>
      <div>
        <label className={label} htmlFor="m-code">Tracked link code (optional)</label>
        <input id="m-code" name="code" maxLength={32} className={input} />
      </div>
      <div className="sm:col-span-3">
        <label className={label} htmlFor="m-note">Note (optional)</label>
        <input id="m-note" name="note" maxLength={500} className={input} />
      </div>
      <div className="flex items-center gap-3 sm:col-span-3">
        <button type="submit" disabled={pending} className={btnPrimary}>{pending ? "Recording…" : "Record conversion"}</button>
        {state && <span role="status" className={`text-sm ${state.ok ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400"}`}>{state.message}</span>}
      </div>
    </form>
  );
}
