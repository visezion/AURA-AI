"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { btnPrimary, input, label } from "@/components/ui";
import { addTeachLink, addTeachText, type MaterialResult } from "./material-actions";

type Tab = "link" | "upload" | "text";
const TABS: { id: Tab; name: string }[] = [
  { id: "link", name: "Link" },
  { id: "upload", name: "Upload" },
  { id: "text", name: "Paste text" },
];
const ACCEPT = ".pdf,.epub,.docx,.txt,.md,.mp3,.m4a,.mp4,.webm,.wav";
const MAX_DOC_MB = 40;
const MAX_MEDIA_MB = 25;
const MEDIA_RE = /\.(mp3|m4a|mp4|webm|wav)$/i;

/** Add teaching material: a link, an uploaded book or recording, or pasted text. Aura keeps only the lessons. */
export function TeachMaterial({ products, canEdit }: { products: { id: number; name: string }[]; canEdit: boolean }) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("link");
  const [productId, setProductId] = useState("");
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const [uploading, setUploading] = useState<number | null>(null); // percent while a file is sent

  if (!canEdit) return null;

  const done = (form: HTMLFormElement, r: MaterialResult) => {
    setNote({ ok: r.ok, text: r.message });
    if (r.ok) {
      form.reset();
      router.refresh();
    }
  };

  // Links and pasted text go through server actions.
  const submitAction = (action: (f: FormData) => Promise<MaterialResult>) => (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    data.set("productId", productId);
    setNote(null);
    startTransition(async () => {
      try {
        done(form, await action(data));
      } catch {
        setNote({ ok: false, text: "Something went wrong. Try again." });
      }
    });
  };

  // Files go to a route handler (server actions are limited to about 1 MB). XHR gives upload progress.
  const submitFile = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const file = data.get("file");
    if (!(file instanceof File) || file.size === 0) return setNote({ ok: false, text: "Choose a file first." });
    const limit = (MEDIA_RE.test(file.name) ? MAX_MEDIA_MB : MAX_DOC_MB) * 1024 * 1024;
    if (file.size > limit) return setNote({ ok: false, text: `That file is too large. ${MEDIA_RE.test(file.name) ? "Recordings" : "Documents"} can be up to ${limit / 1024 / 1024} MB.` });
    data.set("productId", productId);
    setNote(null);
    setUploading(0);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/teach/upload");
    xhr.upload.onprogress = (ev) => ev.lengthComputable && setUploading(Math.round((ev.loaded / ev.total) * 100));
    xhr.onerror = () => {
      setUploading(null);
      setNote({ ok: false, text: "The upload failed. Check your connection and try again." });
    };
    xhr.onload = () => {
      setUploading(null);
      let message = "The upload failed. Try again.";
      try {
        message = (JSON.parse(xhr.responseText) as { message?: string }).message ?? message;
      } catch {
        /* not JSON (for example a proxy error page) */
      }
      done(form, xhr.status === 200 ? { ok: true, message: "Uploaded. Aura is reading it now; the lessons will appear here for you to approve." } : { ok: false, message });
    };
    xhr.send(data);
  };

  const busy = pending || uploading !== null;

  return (
    <div>
      <p className="mb-4 text-sm text-stone-600 dark:text-stone-400">
        Upload books and documents you own, or share a link. Aura keeps only the lessons, not the file. You approve each lesson before your marketers follow it.
      </p>

      <div role="tablist" className="mb-4 inline-flex rounded-lg border border-stone-200 bg-stone-50 p-0.5 dark:border-stone-700 dark:bg-stone-950">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => {
              setTab(t.id);
              setNote(null);
            }}
            className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
              tab === t.id ? "bg-white text-teal-800 shadow-sm dark:bg-stone-800 dark:text-teal-300" : "text-stone-600 hover:text-stone-900 dark:text-stone-400 dark:hover:text-stone-100"
            }`}
          >
            {t.name}
          </button>
        ))}
      </div>

      <form onSubmit={tab === "link" ? submitAction(addTeachLink) : tab === "text" ? submitAction(addTeachText) : submitFile} className="space-y-3">
        {tab === "link" && (
          <div>
            <label className={label} htmlFor="teach-url">
              Web address
            </label>
            <input id="teach-url" name="url" type="url" required placeholder="https://… (an article or a YouTube video)" className={input} />
            <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">
              For YouTube, Aura reads the captions. If a video has none, paste its transcript on the Paste text tab.
            </p>
          </div>
        )}

        {tab === "upload" && (
          <div>
            <label className={label} htmlFor="teach-file">
              Book, document or recording
            </label>
            <input
              id="teach-file"
              name="file"
              type="file"
              required
              accept={ACCEPT}
              className="block w-full text-sm text-stone-700 file:mr-3 file:rounded-lg file:border-0 file:bg-teal-50 file:px-3 file:py-2 file:text-sm file:font-medium file:text-teal-800 hover:file:bg-teal-100 dark:text-stone-300 dark:file:bg-teal-950 dark:file:text-teal-300"
            />
            <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">
              PDF, EPUB, Word (.docx), text or Markdown up to {MAX_DOC_MB} MB. Audio or video (mp3, m4a, mp4, webm, wav) up to {MAX_MEDIA_MB} MB; reading recordings needs an OpenAI key in Settings › AI.
            </p>
          </div>
        )}

        {tab === "text" && (
          <>
            <div>
              <label className={label} htmlFor="teach-title">
                Title
              </label>
              <input id="teach-title" name="title" required maxLength={200} placeholder="For example: Notes from a sales workshop" className={input} />
            </div>
            <div>
              <label className={label} htmlFor="teach-text">
                Text
              </label>
              <textarea id="teach-text" name="text" required rows={6} maxLength={200_000} placeholder="Paste an article, transcript or your own notes" className={input} />
            </div>
          </>
        )}

        {tab !== "text" && (
          <div>
            <label className={label} htmlFor="teach-title-opt">
              Title (optional)
            </label>
            <input id="teach-title-opt" name="title" maxLength={200} placeholder="Aura uses the file or page name if you leave this empty" className={input} />
          </div>
        )}

        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-48">
            <label className={label} htmlFor="teach-product">
              Applies to
            </label>
            <select id="teach-product" value={productId} onChange={(e) => setProductId(e.target.value)} className={input}>
              <option value="">All products</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <button type="submit" disabled={busy} className={btnPrimary}>
            {uploading !== null ? `Uploading ${uploading}%` : pending ? "Adding…" : tab === "upload" ? "Upload" : "Add"}
          </button>
        </div>

        {uploading !== null && (
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-stone-200 dark:bg-stone-800" aria-hidden>
            <div className="h-full bg-teal-600 transition-all" style={{ width: `${uploading}%` }} />
          </div>
        )}
        {note && (
          <p role="status" className={`text-sm ${note.ok ? "text-teal-700 dark:text-teal-400" : "text-red-700 dark:text-red-400"}`}>
            {note.text}
          </p>
        )}
      </form>
    </div>
  );
}

export default TeachMaterial;
