"use client";

import { useActionState } from "react";
import { btnPrimary, input, label } from "@/components/ui";
import type { ConnectorSpec } from "@/lib/connector-specs";
import { connectMastodon, connectSmtp, type ConnectState } from "./actions";

export type ProductChoice = { id: number; name: string };

/** Which product a connection belongs to: shared by all products, or one product's own account or mailbox. */
function ProductSelect({ products, idPrefix, email = false }: { products: ProductChoice[]; idPrefix: string; email?: boolean }) {
  if (products.length < 2) return null;
  return (
    <div className="sm:col-span-2">
      <label htmlFor={`${idPrefix}-product`} className={label}>
        Used for
      </label>
      <select id={`${idPrefix}-product`} name="productId" defaultValue="" className={input}>
        <option value="">All products (shared)</option>
        {products.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name} only
          </option>
        ))}
      </select>
      <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">
        {email
          ? "Give each product its own mailbox on its own domain, so its proposals and emails show that product's address. A product without its own mailbox uses a shared one; it never uses another product's."
          : "A product's own account is used for that product's posts; products without one use a shared account. Another product's account is never used."}
      </p>
    </div>
  );
}

function Result({ state }: { state: ConnectState }) {
  if (!state) return null;
  return (
    <p role="status" className={`rounded-lg px-3 py-2 text-sm sm:col-span-2 ${state.ok ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200" : "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200"}`}>
      {state.message}
    </p>
  );
}

export function MastodonForm({ products = [] }: { products?: ProductChoice[] }) {
  const [state, action, pending] = useActionState(connectMastodon, null);
  return (
    <form action={action} className="grid gap-4 sm:grid-cols-2">
      <p className="text-sm text-stone-600 sm:col-span-2 dark:text-stone-300">
        In Mastodon, open Preferences › Development › New application. Give it the scopes <code>read:accounts write:statuses read:statuses</code>, save, then copy
        &ldquo;Your access token&rdquo;.
      </p>
      <Result state={state} />
      <div>
        <label htmlFor="m-url" className={label}>
          Instance URL
        </label>
        <input id="m-url" name="instanceUrl" type="url" required placeholder="https://mastodon.social" className={input} />
      </div>
      <div>
        <label htmlFor="m-token" className={label}>
          Access token
        </label>
        <input id="m-token" name="accessToken" type="password" required autoComplete="off" className={input} />
      </div>
      <ProductSelect products={products} idPrefix="m" />
      <div className="sm:col-span-2">
        <button type="submit" disabled={pending} className={btnPrimary}>
          {pending ? "Connecting…" : "Connect and test"}
        </button>
      </div>
    </form>
  );
}

/** One form for any connector described in CONNECTOR_SPECS. */
export function SpecForm({
  spec,
  steps,
  action,
  products = [],
}: {
  spec: ConnectorSpec;
  steps: string[];
  action: (prev: ConnectState, fd: FormData) => Promise<ConnectState>;
  products?: ProductChoice[];
}) {
  const [state, run, pending] = useActionState(action, null);
  const id = (n: string) => `${spec.kind}-${n}`;
  return (
    <form action={run} className="grid gap-4 sm:grid-cols-2">
      <ol className="list-decimal space-y-1 pl-5 text-sm text-stone-600 sm:col-span-2 dark:text-stone-300">
        {steps.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </ol>
      <Result state={state} />
      {spec.fields.map((f) =>
        f.type === "checkbox" ? (
          <div key={f.name} className="sm:col-span-2">
            <label className="inline-flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
              <input type="checkbox" name={f.name} required={f.required} className="size-4 accent-teal-700" />
              {f.label}
            </label>
          </div>
        ) : (
          <div key={f.name}>
            <label htmlFor={id(f.name)} className={label}>
              {f.label}
            </label>
            {f.type === "select" ? (
              <select id={id(f.name)} name={f.name} defaultValue={f.defaultValue} className={input}>
                {f.options?.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            ) : (
            <input
              id={id(f.name)}
              name={f.name}
              type={f.type === "number" ? "number" : f.type === "password" ? "password" : f.type === "url" ? "url" : "text"}
              required={f.required}
              placeholder={f.placeholder}
              defaultValue={f.defaultValue}
              autoComplete="off"
              min={f.type === "number" ? 0 : undefined}
              className={input}
            />
            )}
            {f.help && <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">{f.help}</p>}
          </div>
        ),
      )}
      {spec.kind !== "search_console" && <ProductSelect products={products} idPrefix={spec.kind} email={spec.channel === "email"} />}
      <div className="sm:col-span-2">
        <button type="submit" disabled={pending} className={btnPrimary}>
          {pending ? "Connecting…" : spec.oauth ? `Continue to ${spec.title}` : "Connect and test"}
        </button>
      </div>
    </form>
  );
}

export function SmtpForm({ products = [] }: { products?: ProductChoice[] }) {
  const [state, action, pending] = useActionState(connectSmtp, null);
  return (
    <form action={action} className="grid gap-4 sm:grid-cols-2">
      <Result state={state} />
      <div>
        <label htmlFor="s-host" className={label}>
          Host
        </label>
        <input id="s-host" name="host" required placeholder="smtp.example.com" className={input} />
      </div>
      <div>
        <label htmlFor="s-port" className={label}>
          Port
        </label>
        <input id="s-port" name="port" type="number" min={1} max={65535} required defaultValue={587} className={input} />
      </div>
      <div className="sm:col-span-2">
        <label className="inline-flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
          <input type="checkbox" name="secure" className="size-4 accent-teal-700" />
          Use TLS from the start (usually for port 465)
        </label>
      </div>
      <div>
        <label htmlFor="s-user" className={label}>
          Username
        </label>
        <input id="s-user" name="username" autoComplete="off" className={input} />
      </div>
      <div>
        <label htmlFor="s-pass" className={label}>
          Password
        </label>
        <input id="s-pass" name="password" type="password" autoComplete="off" className={input} />
      </div>
      <div>
        <label htmlFor="s-from" className={label}>
          From address
        </label>
        <input id="s-from" name="fromAddress" type="email" required className={input} />
      </div>
      <div>
        <label htmlFor="s-name" className={label}>
          From name
        </label>
        <input id="s-name" name="fromName" maxLength={120} className={input} />
      </div>
      <div>
        <label htmlFor="s-dkim" className={label}>
          DKIM selector (optional)
        </label>
        <input id="s-dkim" name="dkimSelector" maxLength={63} placeholder="zmail, google, selector1…" className={input} />
        <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">The name before ._domainkey in this domain&apos;s DKIM record. Leave empty to try the common ones.</p>
      </div>
      <ProductSelect products={products} idPrefix="s" email />
      <div className="sm:col-span-2">
        <button type="submit" disabled={pending} className={btnPrimary}>
          {pending ? "Connecting…" : "Connect and test"}
        </button>
      </div>
    </form>
  );
}
