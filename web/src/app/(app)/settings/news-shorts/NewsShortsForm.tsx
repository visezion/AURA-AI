"use client";

import { useActionState } from "react";
import { btnPrimary, input, label } from "@/components/ui";
import { saveNewsShorts, type NewsShortsState } from "./actions";

export type NewsShortsFormValues = { enabled: boolean; channelName: string; channelPlaceholder: string; voice: string; voices: { id: string; label: string }[]; hasPexels: boolean; hasPixabay: boolean; hasCloudflare: boolean };

function KeyField({ kind, name, saved, href }: { kind: "pexels" | "pixabay"; name: string; saved: boolean; href: string }) {
  return (
    <div>
      <label className={label} htmlFor={`${kind}Key`}>
        {name} API key {saved ? <span className="ml-1 text-xs font-normal text-emerald-700 dark:text-emerald-400">saved</span> : null}
      </label>
      <input id={`${kind}Key`} name={`${kind}Key`} type="password" autoComplete="off" className={input} placeholder={saved ? "Leave empty to keep the saved key" : "Paste the key"} />
      <p className="mt-1 text-xs text-stone-500">
        Free from{" "}
        <a className="underline" href={href} target="_blank" rel="noreferrer">
          {href.replace(/^https:\/\//, "")}
        </a>
        .
      </p>
      {saved ? (
        <label className="mt-1 flex items-center gap-2 text-xs text-stone-500">
          <input type="checkbox" name={`${kind}Remove`} className="h-3.5 w-3.5 rounded border-stone-300" /> Remove the saved key
        </label>
      ) : null}
    </div>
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
        <div className="space-y-3 border-t border-stone-200 pt-4 dark:border-stone-800">
          <div>
            <p className="text-sm font-medium text-stone-900 dark:text-stone-100">Real footage</p>
            <p className="text-sm text-stone-500 dark:text-stone-400">
              Each sentence gets its own moving picture: freely licensed video clips from Wikimedia Commons (no key needed), photos of the people and places in the story from their Wikipedia articles, and, with a free key, many more stock clips from Pixabay or Pexels. Only licences that allow use in videos; every picture is credited in the description, and stock pictures are labelled as illustrative on screen.
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <KeyField kind="pexels" name="Pexels" saved={initial.hasPexels} href="https://www.pexels.com/api/" />
            <KeyField kind="pixabay" name="Pixabay" saved={initial.hasPixabay} href="https://pixabay.com/api/docs/" />
          </div>
        </div>
        <div className="space-y-3 border-t border-stone-200 pt-4 dark:border-stone-800">
          <div>
            <p className="text-sm font-medium text-stone-900 dark:text-stone-100">
              AI pictures for posts {initial.hasCloudflare ? <span className="ml-1 text-xs font-normal text-emerald-700 dark:text-emerald-400">on</span> : null}
            </p>
            <p className="text-sm text-stone-500 dark:text-stone-400">
              Every social post gets its own picture, designed by Aura&apos;s AI art director: a short hook from the post in your brand&apos;s colours, logo and fonts over a photo (the Pexels key above, or free Wikimedia Commons photos). Add a free Cloudflare Workers AI token and the backgrounds are made by an AI image model (FLUX.1 schnell) instead; they are marked &quot;AI-generated image&quot; in a corner. Cloudflare&apos;s free daily allowance covers well over a hundred pictures.
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={label} htmlFor="cfAccount">Cloudflare account ID</label>
              <input id="cfAccount" name="cfAccount" autoComplete="off" className={input} placeholder={initial.hasCloudflare ? "Leave empty to keep the saved one" : "32 letters and digits"} />
            </div>
            <div>
              <label className={label} htmlFor="cfToken">Workers AI API token</label>
              <input id="cfToken" name="cfToken" type="password" autoComplete="off" className={input} placeholder={initial.hasCloudflare ? "Leave empty to keep the saved token" : "Paste the token"} />
            </div>
          </div>
          <p className="text-xs text-stone-500">
            Free:{" "}
            <a className="underline" href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer">
              dash.cloudflare.com › API tokens
            </a>{" "}
            › Create token › &quot;Workers AI&quot; template. The account ID is on the Workers AI page.
          </p>
          {initial.hasCloudflare ? (
            <label className="flex items-center gap-2 text-xs text-stone-500">
              <input type="checkbox" name="cloudflareRemove" className="h-3.5 w-3.5 rounded border-stone-300" /> Remove the saved Cloudflare keys
            </label>
          ) : null}
        </div>
        <button type="submit" className={btnPrimary}>
          {pending ? "Saving…" : "Save"}
        </button>
      </fieldset>
    </form>
  );
}
