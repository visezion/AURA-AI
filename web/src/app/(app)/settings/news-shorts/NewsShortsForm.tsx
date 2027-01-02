"use client";

import { useActionState } from "react";
import { btnPrimary, input, label } from "@/components/ui";
import { saveNewsShorts, type NewsShortsState } from "./actions";

export type NewsShortsFormValues = { enabled: boolean; channelName: string; channelPlaceholder: string; voice: string; voices: { id: string; label: string }[]; hasPexels: boolean; hasPixabay: boolean; hasCloudflare: boolean;
  categories: { id: string; label: string }[];
  /** Each video network: its connected account (null when not connected) and the categories it gets. */
  networks: { id: string; label: string; account: string | null; chosen: string[] }[];
};

/**
 * Where the videos go: for each network, the story categories it gets. One video is made per story and posted to
 * every connected network that ticked its category. The videos grow the pages, never advertise a product.
 */
function NetworkCategories({ networks, categories }: { networks: NewsShortsFormValues["networks"]; categories: NewsShortsFormValues["categories"] }) {
  return (
    <div className="space-y-3 border-t border-stone-200 pt-4 dark:border-stone-800">
      <input type="hidden" name="networksShown" value="1" />
      <div>
        <p className="text-sm font-medium text-stone-900 dark:text-stone-100">Where each video goes</p>
        <p className="text-sm text-stone-500 dark:text-stone-400">
          Tick the kinds of news each network gets. These videos build each page&apos;s audience: they never advertise your products (the product posts do that). Aura only picks stories in the categories ticked for a connected network, and posts each video to every network that wants its category, with a caption written for that network.
        </p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-sm">
          <thead>
            <tr className="text-left text-xs text-stone-500">
              <th className="py-1 pr-3 font-medium">Network</th>
              {categories.map((c) => (
                <th key={c.id} className="px-1 py-1 text-center font-medium">
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-stone-100 dark:divide-stone-800">
            {networks.map((n) => (
              <tr key={n.id}>
                <td className="py-2 pr-3">
                  <span className="block font-medium text-stone-900 dark:text-stone-100">{n.label}</span>
                  <span className={`block text-xs ${n.account ? "text-emerald-700 dark:text-emerald-400" : "text-stone-500"}`}>{n.account ?? "Not connected"}</span>
                </td>
                {categories.map((c) => (
                  <td key={c.id} className="px-1 py-2 text-center">
                    <input type="checkbox" name={`net:${n.id}:${c.id}`} defaultChecked={n.chosen.includes(c.id)} aria-label={`${n.label}: ${c.label}`} className="h-4 w-4 rounded border-stone-300 text-teal-700" />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-stone-500">A network that is not connected is skipped until you connect it in Settings › Connections. Mastodon posts are short, so a video whose sources and picture credits do not fit is not posted there.</p>
    </div>
  );
}



/** A green "Connected" badge: the key is saved and Aura uses it by itself, so it never needs entering again. */
function Connected({ text = "Connected" }: { text?: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-800 ring-1 ring-emerald-200 dark:bg-emerald-950 dark:text-emerald-300 dark:ring-emerald-900">
      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden />
      {text}
    </span>
  );
}

/**
 * One picture source. Connected: a badge and what it adds, with the key fields tucked under "Replace or remove" so a
 * working key is not entered again. Not connected: the fields and where to get a free key.
 */
function Source({ name, adds, connected, children, getIt }: { name: string; adds: string; connected: boolean; children: React.ReactNode; getIt: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-stone-900 dark:text-stone-100">{name}</p>
        {connected ? <Connected /> : <span className="text-xs text-stone-500">Not connected</span>}
      </div>
      <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">{adds}</p>
      {connected ? (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs text-stone-500 underline">Replace or remove</summary>
          <div className="mt-2 space-y-2">{children}</div>
        </details>
      ) : (
        <div className="mt-2 space-y-2">
          {children}
          <p className="text-xs text-stone-500">{getIt}</p>
        </div>
      )}
    </div>
  );
}


const ext = (href: string, text: string) => (
  <a className="underline" href={href} target="_blank" rel="noreferrer">
    {text}
  </a>
);

function KeyInput({ kind, name, saved }: { kind: "pexels" | "pixabay"; name: string; saved: boolean }) {
  return (
    <>
      <label className="sr-only" htmlFor={`${kind}Key`}>
        {name} API key
      </label>
      <input id={`${kind}Key`} name={`${kind}Key`} type="password" autoComplete="off" className={input} placeholder={saved ? `New ${name} key (empty keeps the saved one)` : `Paste the ${name} API key`} />
      {saved ? (
        <label className="flex items-center gap-2 text-xs text-stone-500">
          <input type="checkbox" name={`${kind}Remove`} className="h-3.5 w-3.5 rounded border-stone-300" /> Remove the saved key
        </label>
      ) : null}
    </>
  );
}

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
            <span className="block text-sm font-medium text-stone-900 dark:text-stone-100">Make narrated trending-news videos for your pages</span>
            <span className="block text-sm text-stone-500 dark:text-stone-400">
              Starts at 5 a day and only grows (up to 20) while the videos get real views and none are removed. Each video covers a different story that several outlets report, in Aura&apos;s own words with the outlets named, checked against them, and read by a free voice that runs on your server.
            </span>
          </span>
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className={label} htmlFor="channelName">Name on the videos</label>
            <input id="channelName" name="channelName" className={input} maxLength={40} defaultValue={initial.channelName} placeholder={initial.channelPlaceholder} />
            <p className="mt-1 text-xs text-stone-500">Empty: your YouTube channel&apos;s name (or the first connected page&apos;s).</p>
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
        <NetworkCategories networks={initial.networks} categories={initial.categories} />
        <div className="space-y-3 border-t border-stone-200 pt-4 dark:border-stone-800">
          <div>
            <p className="text-sm font-medium text-stone-900 dark:text-stone-100">Pictures and footage</p>
            <p className="text-sm text-stone-500 dark:text-stone-400">
              Every sentence of a video and every post picture gets its own image from the sources below, only under licences that allow reuse, credited in the description. Before an image is used, Aura&apos;s AI looks at it next to its sentence and swaps anything that does not fit the story. A connected source is used by itself: nothing to enter again.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium text-stone-900 dark:text-stone-100">Free open libraries</p>
                <Connected text="Connected · no key needed" />
              </div>
              <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">Wikimedia Commons clips and photos, Wikipedia photos of the people and places in a story, Openverse (Flickr, museums and more) and NASA&apos;s image library.</p>
            </div>
            <Source name="Pixabay" adds="Stock video clips and photos." connected={initial.hasPixabay} getIt={<>Free: sign in at {ext("https://pixabay.com/api/docs/", "pixabay.com/api/docs")}; the key is under &quot;key (required)&quot;.</>}>
              <KeyInput kind="pixabay" name="Pixabay" saved={initial.hasPixabay} />
            </Source>
            <Source name="Pexels" adds="Stock video clips and photos." connected={initial.hasPexels} getIt={<>Free from {ext("https://www.pexels.com/api/", "pexels.com/api")} (Pexels sometimes pauses new keys).</>}>
              <KeyInput kind="pexels" name="Pexels" saved={initial.hasPexels} />
            </Source>
            <Source
              name="AI images (Cloudflare Workers AI)"
              adds="AI-made backgrounds for post pictures, and an illustration for a video sentence no real picture fits (FLUX.1 schnell; marked &quot;AI-generated image&quot;). The free daily allowance covers well over a hundred pictures."
              connected={initial.hasCloudflare}
              getIt={<>Free: {ext("https://dash.cloudflare.com/profile/api-tokens", "dash.cloudflare.com › API tokens")} › Create token › &quot;Workers AI&quot; template. The account ID is on the Workers AI page.</>}
            >
              <label className="sr-only" htmlFor="cfAccount">Cloudflare account ID</label>
              <input id="cfAccount" name="cfAccount" autoComplete="off" className={input} placeholder={initial.hasCloudflare ? "New account ID (empty keeps the saved one)" : "Cloudflare account ID (32 letters and digits)"} />
              <label className="sr-only" htmlFor="cfToken">Workers AI API token</label>
              <input id="cfToken" name="cfToken" type="password" autoComplete="off" className={input} placeholder={initial.hasCloudflare ? "New token (empty keeps the saved one)" : "Workers AI API token"} />
              {initial.hasCloudflare ? (
                <label className="flex items-center gap-2 text-xs text-stone-500">
                  <input type="checkbox" name="cloudflareRemove" className="h-3.5 w-3.5 rounded border-stone-300" /> Remove the saved Cloudflare keys
                </label>
              ) : null}
            </Source>
          </div>
        </div>
        <button type="submit" className={btnPrimary}>
          {pending ? "Saving…" : "Save"}
        </button>
      </fieldset>
    </form>
  );
}
