"use client";

import { Sparkles } from "lucide-react";
import { useActionState, useState } from "react";
import { btnPrimary, input, label } from "@/components/ui";
import { SOCIAL_NETWORKS, type SocialNetwork } from "@/db/schema";
import { saveBranding, type BrandingState } from "./actions";

const PRESETS = ["#0f766e", "#1d4ed8", "#6d28d9", "#be185d", "#c2410c", "#15803d", "#0e7490", "#1c1917"];

const SOCIAL_PLACEHOLDER: Record<SocialNetwork, string> = {
  tiktok: "https://www.tiktok.com/@yourname",
  instagram: "https://www.instagram.com/yourname",
  facebook: "https://www.facebook.com/yourpage",
  youtube: "https://www.youtube.com/@yourchannel",
  x: "https://x.com/yourname",
  linkedin: "https://www.linkedin.com/company/yourcompany",
  threads: "https://www.threads.net/@yourname",
  pinterest: "https://www.pinterest.com/yourname",
  bluesky: "https://bsky.app/profile/yourname.bsky.social",
  mastodon: "https://mastodon.social/@yourname",
  telegram: "https://t.me/yourchannel",
};

export type BrandingFormValues = {
  appName: string;
  companyName: string;
  tagline: string;
  primaryColor: string;
  websiteUrl: string;
  contact: string;
  logoUrl: string | null;
  socialLabels: Record<SocialNetwork, string>;
  socialLinks: Partial<Record<SocialNetwork, string>>;
};

function Msg({ state }: { state: BrandingState }) {
  if (!state) return null;
  return (
    <p role="status" className={`rounded-lg px-3 py-2 text-sm ${state.ok ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200" : "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200"}`}>
      {state.message}
    </p>
  );
}

export function BrandingForm({ initial, canEdit }: { initial: BrandingFormValues; canEdit: boolean }) {
  const [state, action, pending] = useActionState(saveBranding, null);
  const [name, setName] = useState(initial.appName);
  const [tagline, setTagline] = useState(initial.tagline);
  const [color, setColor] = useState(initial.primaryColor);
  const [logo, setLogo] = useState<string | null>(initial.logoUrl);
  const [removeLogo, setRemoveLogo] = useState(false);
  const shownLogo = removeLogo ? null : logo;

  return (
    <form action={action} className="grid gap-8 lg:grid-cols-[1fr_20rem]">
      <fieldset disabled={!canEdit || pending} className="min-w-0 space-y-6">
        <Msg state={state} />

        <section className="space-y-4">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">Identity</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={label} htmlFor="appName">App name</label>
              <input id="appName" name="appName" className={input} maxLength={40} placeholder="Aura" value={name} onChange={(e) => setName(e.target.value)} />
              <p className="mt-1 text-xs text-stone-500">Shown in the sidebar, browser tab, sign-in page and public pages.</p>
            </div>
            <div>
              <label className={label} htmlFor="companyName">Company name</label>
              <input id="companyName" name="companyName" className={input} maxLength={80} defaultValue={initial.companyName} placeholder="Your company" />
              <p className="mt-1 text-xs text-stone-500">Used in the Privacy Policy, Terms and footer.</p>
            </div>
            <div className="sm:col-span-2">
              <label className={label} htmlFor="tagline">Tagline</label>
              <input id="tagline" name="tagline" className={input} maxLength={80} placeholder="Marketing assistant" value={tagline} onChange={(e) => setTagline(e.target.value)} />
            </div>
          </div>
        </section>

        <section className="space-y-4">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">Logo</h2>
          <div className="flex flex-wrap items-center gap-4">
            <div className="grid size-20 place-items-center overflow-hidden rounded-2xl border border-stone-200 bg-white dark:border-stone-700 dark:bg-stone-800">
              {shownLogo ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={shownLogo} alt="Current logo" className="size-full object-contain" />
              ) : (
                <span className="grid size-full place-items-center text-white" style={{ background: color }}>
                  <Sparkles className="size-8" aria-hidden />
                </span>
              )}
            </div>
            <div className="space-y-2 text-sm">
              <label className={label} htmlFor="logo">Upload a logo</label>
              <input
                id="logo"
                name="logo"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="block text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-stone-100 file:px-3 file:py-1.5 file:text-sm file:font-medium dark:file:bg-stone-800"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) {
                    setLogo(URL.createObjectURL(f));
                    setRemoveLogo(false);
                  }
                }}
              />
              <p className="text-xs text-stone-500">Square PNG, JPEG or WebP, under 700 KB. 1024×1024 works for every developer portal.</p>
              {initial.logoUrl && (
                <label className="flex items-center gap-2 text-xs">
                  <input type="checkbox" name="removeLogo" checked={removeLogo} onChange={(e) => setRemoveLogo(e.target.checked)} className="accent-teal-700" />
                  Remove the uploaded logo and use the default
                </label>
              )}
            </div>
          </div>
        </section>

        <section className="space-y-4">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">Theme colour</h2>
          <div className="flex flex-wrap items-center gap-2">
            {PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setColor(p)}
                aria-label={`Use colour ${p}`}
                aria-pressed={color === p}
                className={`size-8 rounded-full ring-offset-2 ring-offset-white dark:ring-offset-stone-900 ${color === p ? "ring-2 ring-stone-900 dark:ring-white" : ""}`}
                style={{ background: p }}
              />
            ))}
            <label className="ml-2 flex items-center gap-2 text-sm">
              <span className="sr-only">Custom colour</span>
              <input type="color" value={color} onChange={(e) => setColor(e.target.value)} className="h-8 w-10 cursor-pointer rounded border border-stone-200 dark:border-stone-700" />
            </label>
            <input name="primaryColor" aria-label="Colour code" className={`${input} w-28 font-mono`} value={color} onChange={(e) => setColor(e.target.value)} maxLength={7} />
          </div>
          <p className="text-xs text-stone-500">Buttons, links, highlights and the sign-in page use this colour. Pick a darker shade so white text stays readable.</p>
        </section>

        <section className="space-y-4">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">Website and contact</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={label} htmlFor="websiteUrl">Company website</label>
              <input id="websiteUrl" name="websiteUrl" type="url" className={input} defaultValue={initial.websiteUrl} placeholder="https://example.com" />
            </div>
            <div>
              <label className={label} htmlFor="contact">Privacy contact (email or web page)</label>
              <input id="contact" name="contact" className={input} defaultValue={initial.contact} placeholder="privacy@example.com" />
              <p className="mt-1 text-xs text-stone-500">Shown in the Privacy Policy and Data deletion pages.</p>
            </div>
          </div>
        </section>

        <section className="space-y-4">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">Social profiles</h2>
          <p className="text-xs text-stone-500">Your company&apos;s public pages. They appear in the footer of the public pages. Leave empty to hide.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {SOCIAL_NETWORKS.map((n) => (
              <div key={n}>
                <label className={label} htmlFor={`social_${n}`}>{initial.socialLabels[n]}</label>
                <input id={`social_${n}`} name={`social_${n}`} type="url" className={input} defaultValue={initial.socialLinks[n] ?? ""} placeholder={SOCIAL_PLACEHOLDER[n]} />
              </div>
            ))}
          </div>
        </section>

        {canEdit && (
          <button type="submit" className={btnPrimary}>
            {pending ? "Saving…" : "Save branding"}
          </button>
        )}
      </fieldset>

      <aside aria-label="Preview" className="space-y-3 lg:sticky lg:top-6 lg:self-start">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">Preview</h2>
        <div className="overflow-hidden rounded-xl border border-stone-200 bg-white shadow-sm dark:border-stone-800 dark:bg-stone-900">
          <div className="flex items-center gap-2 border-b border-stone-100 p-4 dark:border-stone-800">
            {shownLogo ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={shownLogo} alt="" className="size-8 rounded-lg object-contain" />
            ) : (
              <span className="grid size-8 place-items-center rounded-lg text-white" style={{ background: color }}>
                <Sparkles className="size-4" aria-hidden />
              </span>
            )}
            <span className="font-semibold">{name.trim() || "Aura"}</span>
          </div>
          <div className="space-y-3 p-4 text-sm">
            <p className="text-stone-500 dark:text-stone-400">{tagline.trim() || "Marketing assistant"}</p>
            <span className="block rounded-lg px-3 py-2 font-medium" style={{ background: `color-mix(in oklab, ${color} 12%, transparent)`, color }}>
              Active menu item
            </span>
            <span className="inline-block rounded-lg px-4 py-2 font-semibold text-white" style={{ background: color }}>
              Primary button
            </span>
            <p>
              A <span className="underline" style={{ color }}>link</span> in your colour.
            </p>
          </div>
        </div>
      </aside>
    </form>
  );
}
