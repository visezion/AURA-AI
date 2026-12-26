"use client";

import { useActionState, useState } from "react";
import { SubmitButton } from "@/components/client";
import { btnPrimary, btnSecondary, input, label } from "@/components/ui";
import { generateOne, importBrand, makeVideo, queueKit, saveBrand, type StudioState } from "./actions";

function Msg({ s }: { s: StudioState }) {
  if (!s) return null;
  return (
    <p role="status" className={`text-sm ${s.ok ? "text-teal-700 dark:text-teal-400" : "text-red-700 dark:text-red-400"}`}>
      {s.message}
    </p>
  );
}

export function BrandForm({ productId, brand, fonts }: { productId: number; brand: { primary: string; accent: string; background: string; font: string }; fonts: string[] }) {
  const [state, action] = useActionState(saveBrand, null);
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-4">
      <input type="hidden" name="productId" value={productId} />
      {(["primary", "accent", "background"] as const).map((k) => (
        <div key={k}>
          <label className={label} htmlFor={`b-${k}`}>{k[0]!.toUpperCase() + k.slice(1)}</label>
          <input id={`b-${k}`} name={k} defaultValue={brand[k]} pattern="#[0-9a-fA-F]{6}" className={input} required />
        </div>
      ))}
      <div>
        <label className={label} htmlFor="b-font">Font</label>
        <select id="b-font" name="font" defaultValue={brand.font} className={input}>
          {fonts.map((f) => <option key={f} value={f}>{f}</option>)}
        </select>
      </div>
      <div className="flex items-center gap-3 sm:col-span-4">
        <SubmitButton className={btnPrimary} pendingText="Saving…">Save brand</SubmitButton>
        <Msg s={state} />
      </div>
    </form>
  );
}

export function ImportBrandForm({ productId }: { productId: number }) {
  const [state, action] = useActionState(importBrand, null);
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="productId" value={productId} />
      <SubmitButton className={btnSecondary} pendingText="Reading the website…">
        Import from website
      </SubmitButton>
      <Msg s={state} />
    </form>
  );
}

export function KitForm({ productId }: { productId: number }) {
  const [state, action] = useActionState(queueKit, null);
  return (
    <form action={action} className="flex items-center gap-3">
      <input type="hidden" name="productId" value={productId} />
      <SubmitButton className={btnPrimary} pendingText="Queuing…">Generate standard kit</SubmitButton>
      <Msg s={state} />
    </form>
  );
}

export function ImageForm({ productId, aspects }: { productId: number; aspects: { key: string; label: string }[] }) {
  const [state, action] = useActionState(generateOne, null);
  const [template, setTemplate] = useState("headline");
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-2">
      <input type="hidden" name="productId" value={productId} />
      <div>
        <label className={label} htmlFor="i-template">Template</label>
        <select id="i-template" name="template" value={template} onChange={(e) => setTemplate(e.target.value)} className={input}>
          <option value="headline">Headline</option>
          <option value="feature">Features (verified, one per line)</option>
          <option value="steps">How it works (steps)</option>
          <option value="stat">Stat (real number with source)</option>
        </select>
      </div>
      <div>
        <label className={label} htmlFor="i-aspect">Size</label>
        <select id="i-aspect" name="aspect" className={input}>
          {aspects.map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}
        </select>
      </div>
      {template !== "stat" && (
        <>
          <div>
            <label className={label} htmlFor="i-title">Title</label>
            <input id="i-title" name="title" className={input} maxLength={140} />
          </div>
          {template === "headline" && (
            <div>
              <label className={label} htmlFor="i-sub">Subtitle</label>
              <input id="i-sub" name="subtitle" className={input} maxLength={200} />
            </div>
          )}
          {(template === "feature" || template === "steps") && (
            <div className="sm:col-span-2">
              <label className={label} htmlFor="i-items">{template === "feature" ? "Features (max 3, must be true)" : "Steps (2 to 4)"}</label>
              <textarea id="i-items" name="items" rows={3} className={input} />
            </div>
          )}
        </>
      )}
      {template === "stat" && (
        <>
          <div>
            <label className={label} htmlFor="s-v">Number</label>
            <input id="s-v" name="statValue" className={input} placeholder="7,941" required />
          </div>
          <div>
            <label className={label} htmlFor="s-l">What it counts</label>
            <input id="s-l" name="statLabel" className={input} placeholder="Stack Overflow views on this question" required />
          </div>
          <div className="sm:col-span-2">
            <label className={label} htmlFor="s-s">Source (required)</label>
            <input id="s-s" name="statSource" className={input} placeholder="stackoverflow.com/questions/…" required />
          </div>
        </>
      )}
      <div className="flex items-center gap-3 sm:col-span-2">
        <SubmitButton className={btnSecondary} pendingText="Rendering…">Create image</SubmitButton>
        <Msg s={state} />
      </div>
    </form>
  );
}

export function VideoForm({ productId, languages, ffmpeg }: { productId: number; languages: [string, string][]; ffmpeg: boolean }) {
  const [state, action] = useActionState(makeVideo, null);
  if (!ffmpeg) return <p className="text-sm text-stone-600 dark:text-stone-300">FFmpeg is not available on this server, so videos cannot be created here.</p>;
  return (
    <form action={action} className="flex flex-wrap items-end gap-3">
      <input type="hidden" name="productId" value={productId} />
      <div>
        <label className={label} htmlFor="v-format">Format</label>
        <select id="v-format" name="format" className={input}>
          <option value="16:9">16:9 (landscape)</option>
          <option value="9:16">9:16 (vertical)</option>
          <option value="1:1">1:1 (square)</option>
        </select>
      </div>
      <div>
        <label className={label} htmlFor="v-angle">Opening</label>
        <select id="v-angle" name="angle" className={input} defaultValue="auto">
          <option value="auto">Best so far (picked from results)</option>
          <option value="pain">The problem it solves</option>
          <option value="outcome">The result people want</option>
          <option value="curiosity">A curious hook</option>
          <option value="howto">How it works</option>
          <option value="identity">Who it is for</option>
        </select>
      </div>
      <div>
        <label className={label} htmlFor="v-lang">Language</label>
        <select id="v-lang" name="language" className={input}>
          {languages.map(([k, n]) => <option key={k} value={k}>{n}</option>)}
        </select>
      </div>
      <SubmitButton className={btnSecondary} pendingText="Rendering video…">Create video</SubmitButton>
      <Msg s={state} />
    </form>
  );
}
