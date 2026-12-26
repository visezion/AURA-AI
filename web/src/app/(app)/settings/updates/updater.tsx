"use client";

import { CheckCircle2, Loader2, RefreshCw, XCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import type { UpdateStatus } from "@/server/updates";
import { installUpdate } from "./actions";

type Live = { version: string; status: UpdateStatus; log: string };

const ACTIVE = new Set(["requested", "running"]);

/** Update button and live progress. Keeps polling while the server rebuilds and restarts (requests fail meanwhile). */
export function Updater({ latest, current, canInstall, ready, initial }: { latest: string | null; current: string; canInstall: boolean; ready: boolean; initial: Live }) {
  const [live, setLive] = useState<Live>(initial);
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const [polling, setPolling] = useState(ACTIVE.has(initial.status.state));
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const poll = useCallback(async () => {
    try {
      const res = await fetch("/api/updates/status", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const j = (await res.json()) as Live;
      setLive(j);
      setOffline(false);
      if (!ACTIVE.has(j.status.state)) setPolling(false);
    } catch {
      setOffline(true); // the web container is restarting
    }
  }, []);

  useEffect(() => {
    if (!polling) return;
    let stop = false;
    const loop = async () => {
      await poll();
      if (!stop) timer.current = setTimeout(loop, 3000);
    };
    timer.current = setTimeout(loop, 1500);
    return () => {
      stop = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [polling, poll]);

  const st = live.status;
  const running = ACTIVE.has(st.state) || (polling && offline);
  const finished = st.state === "succeeded" || st.state === "failed";
  const versionNow = live.version;
  const installed = !!latest && (versionNow === latest || (st.state === "succeeded" && st.to === latest));

  // Once the new version answers, reload so the whole page (banner, versions, notes) comes from it.
  useEffect(() => {
    if (st.state !== "succeeded" || versionNow === current) return;
    const t = setTimeout(() => window.location.reload(), 4000);
    return () => clearTimeout(t);
  }, [st.state, versionNow, current]);

  return (
    <div className="space-y-4">
      {latest && canInstall && !running && !installed && (
        <div>
          <button
            type="button"
            disabled={pending || !ready}
            onClick={() => {
              if (!window.confirm(`Install ${latest} now? Aura backs up the database, rebuilds and restarts (a few minutes, during which the app is briefly unavailable). If the new version does not start, the previous one is restored.`)) return;
              setError("");
              start(async () => {
                const r = await installUpdate(latest);
                if (!r.ok) {
                  setError(r.message);
                  return;
                }
                setLive((l) => ({ ...l, status: { state: "requested", to: latest, message: "Waiting for the server's updater to start" } }));
                setPolling(true);
              });
            }}
            className="inline-flex items-center gap-2 rounded-xl bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-teal-800 disabled:opacity-50"
          >
            {pending ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <RefreshCw className="size-4" aria-hidden />} Update to {latest}
          </button>
        </div>
      )}

      {error && (
        <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
          {error}
        </p>
      )}

      {(running || finished) && (
        <div
          role="status"
          className={`rounded-xl border p-4 text-sm ${
            running
              ? "border-teal-200 bg-teal-50 text-teal-950 dark:border-teal-900 dark:bg-teal-950/40 dark:text-teal-100"
              : st.state === "succeeded"
                ? "border-emerald-200 bg-emerald-50 text-emerald-950 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100"
                : "border-red-200 bg-red-50 text-red-950 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100"
          }`}
        >
          <p className="flex items-center gap-2 font-semibold">
            {running ? <Loader2 className="size-4 animate-spin" aria-hidden /> : st.state === "succeeded" ? <CheckCircle2 className="size-4" aria-hidden /> : <XCircle className="size-4" aria-hidden />}
            {running ? `Updating${st.to ? ` to ${st.to}` : ""}...` : st.state === "succeeded" ? `Updated to ${st.to}` : `Update${st.to ? ` to ${st.to}` : ""} failed`}
          </p>
          <p className="mt-1">{offline && running ? "Aura is restarting with the new version. This page reconnects by itself." : st.message}</p>
          <p className="mt-1 text-xs opacity-80">
            Running now: {versionNow}
            {st.from && !(running && st.from === versionNow) ? ` · before: ${st.from}` : ""}
            {st.requestedBy ? ` · requested by ${st.requestedBy}` : ""}
          </p>
          {st.state === "succeeded" && versionNow !== current && (
            <p className="mt-3 flex items-center gap-2 text-xs">
              <Loader2 className="size-3 animate-spin" aria-hidden /> Reloading with the new version...
            </p>
          )}
        </div>
      )}

      {live.log && (
        <details className="rounded-xl border border-stone-200 dark:border-stone-800" open={running}>
          <summary className="cursor-pointer px-4 py-2 text-sm font-medium text-stone-700 dark:text-stone-300">Updater log</summary>
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words border-t border-stone-200 bg-stone-50 px-4 py-3 text-xs text-stone-700 dark:border-stone-800 dark:bg-stone-950 dark:text-stone-300">{live.log}</pre>
        </details>
      )}
    </div>
  );
}
