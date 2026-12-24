"use client";

import { useActionState } from "react";
import { signup } from "@/app/actions";

const field =
  "w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-900 shadow-sm outline-none transition placeholder:text-stone-400 focus:border-[var(--site-primary,#0f766e)] focus:ring-2 focus:ring-[var(--site-primary,#0f766e)]/30";

export default function SignupForm({
  slug,
  productName,
  attribution = {},
  pageId,
  variant,
}: {
  slug: string;
  productName: string;
  attribution?: Record<string, string>;
  /** Hosted page the visitor is on; the server re-validates it belongs to this product and is published. */
  pageId?: number;
  variant?: string;
}) {
  const [state, action, pending] = useActionState(signup.bind(null, slug), null);

  return (
    <div>
      {!state?.ok && (
        <form key={JSON.stringify(state?.values ?? null)} action={action} className="space-y-4">
          <div>
            <label htmlFor="signup-name" className="mb-1 block text-sm font-medium text-[var(--site-text,#44403c)]">
              Name <span className="font-normal text-stone-400">(optional)</span>
            </label>
            <input id="signup-name" name="name" type="text" defaultValue={state?.values?.name} autoComplete="name" maxLength={120} className={field} />
          </div>
          <div>
            <label htmlFor="signup-email" className="mb-1 block text-sm font-medium text-[var(--site-text,#44403c)]">
              Email
            </label>
            <input
              id="signup-email"
              name="email"
              type="email"
              defaultValue={state?.values?.email}
              required
              maxLength={254}
              autoComplete="email"
              className={field}
            />
          </div>
          {pageId ? <input type="hidden" name="page_id" value={pageId} /> : null}
          {variant ? <input type="hidden" name="variant" value={variant} /> : null}
          {Object.entries(attribution).map(([k, v]) => (
            <input key={k} type="hidden" name={k} value={v} />
          ))}
          <div aria-hidden="true" className="absolute -left-[9999px] h-0 w-0 overflow-hidden">
            <label>
              Website
              <input type="text" name="website" tabIndex={-1} autoComplete="off" defaultValue="" />
            </label>
          </div>
          <label className="flex items-start gap-2 text-sm text-[var(--site-text,#44403c)]">
            <input
              type="checkbox"
              name="consent"
              required
              className="mt-0.5 h-4 w-4 rounded border-stone-300 accent-[var(--site-primary,#0f766e)]"
            />
            <span>I agree to receive emails about {productName}. I can unsubscribe at any time.</span>
          </label>
          <button
            type="submit"
            disabled={pending}
            className="inline-flex w-full items-center justify-center rounded-lg bg-[var(--site-primary,#0f766e)] px-4 py-2.5 text-sm font-medium text-[var(--site-on-primary,#fff)] shadow-sm transition hover:brightness-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--site-primary,#0f766e)] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {pending ? "Signing up..." : "Sign up"}
          </button>
        </form>
      )}
      <div aria-live="polite" className="mt-3 text-sm">
        {state && (
          <p className={state.ok ? "font-medium text-emerald-700" : "text-red-700"}>{state.message}</p>
        )}
      </div>
    </div>
  );
}
