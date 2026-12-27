"use client";

import { CheckCircle2, Download, Loader2, Upload, XCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Card, CardTitle, btnPrimary, btnSecondary, input, label } from "@/components/ui";
import type { MigrateStatus } from "@/server/migrate";
import { beginRestore, makeBackup } from "./actions";

type Live = {
  status: MigrateStatus;
  exportFile: { size: number; createdAt: string } | null;
  upload: { size: number; uploadedAt: string } | null;
  log: string;
};

const ACTIVE = new Set(["requested", "running"]);
const MIN = 12;

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}
/** Same text on the server and in the browser (a local format differs between them and breaks hydration). */
const when = (iso: string) => `${new Date(iso).toISOString().replace("T", " ").slice(0, 16)} UTC`;

function StatusLine({ st, offline }: { st: MigrateStatus; offline: boolean }) {
  if (offline) {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
        <Loader2 className="h-4 w-4 animate-spin" /> Aura is restarting with the moved data. This page keeps checking.
      </p>
    );
  }
  if (ACTIVE.has(st.state)) {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
        <Loader2 className="h-4 w-4 animate-spin" /> {st.message || "Working"}
      </p>
    );
  }
  if (st.state === "failed") {
    return (
      <p role="status" className="flex items-start gap-2 text-sm text-red-700 dark:text-red-400">
        <XCircle className="mt-0.5 h-4 w-4 shrink-0" /> {st.message || "It did not work."}
      </p>
    );
  }
  if (st.state === "succeeded" || st.state === "ready") {
    return (
      <p role="status" className="flex items-start gap-2 text-sm text-teal-700 dark:text-teal-300">
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> {st.message}
      </p>
    );
  }
  return null;
}

/** Make, download and restore full backups, with live progress (including while the server restarts after a restore). */
export function Mover({ ready, initial, organizations }: { ready: boolean; initial: Live; organizations: string[] }) {
  const [live, setLive] = useState<Live>(initial);
  const [signedOut, setSignedOut] = useState(false);
  const [offline, setOffline] = useState(false);
  const [polling, setPolling] = useState(ACTIVE.has(initial.status.state));
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const [p1, setP1] = useState("");
  const [p2, setP2] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [rPass, setRPass] = useState("");
  const [confirm, setConfirm] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const poll = useCallback(async () => {
    try {
      const res = await fetch("/api/migrate/status", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const j = (await res.json()) as { signedIn: boolean } & Partial<Live>;
      setOffline(false);
      if (!j.signedIn) {
        // After a restore the database (and so this session) is replaced.
        setSignedOut(true);
        setLive((l) => ({ ...l, status: { ...l.status, ...j.status } }));
        if (!ACTIVE.has(j.status?.state ?? "")) setPolling(false);
        return;
      }
      setLive({ status: j.status!, exportFile: j.exportFile ?? null, upload: j.upload ?? null, log: j.log ?? "" });
      if (!ACTIVE.has(j.status!.state)) setPolling(false);
    } catch {
      setOffline(true);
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
  const busy = ACTIVE.has(st.state) || (polling && offline);
  const exportBusy = busy && st.op === "export";
  const restoreBusy = busy && st.op === "restore";
  const moved = st.op === "restore" && st.state === "succeeded";
  const passError = p1 && p1.length < MIN ? `At least ${MIN} characters.` : p2 && p1 !== p2 ? "The two passphrases are different." : "";

  const upload = () => {
    if (!file) return;
    setError("");
    setProgress(0);
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", "/api/migrate/upload");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => e.lengthComputable && setProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      setProgress(null);
      let j: { ok?: boolean; message?: string; size?: number } = {};
      try {
        j = JSON.parse(xhr.responseText) as typeof j;
      } catch {
        // not JSON
      }
      if (xhr.status === 200 && j.ok) {
        setLive((l) => ({ ...l, upload: { size: j.size ?? file.size, uploadedAt: new Date().toISOString() } }));
        setFile(null);
      } else setError(j.message || `The upload failed (HTTP ${xhr.status}).`);
    };
    xhr.onerror = () => {
      setProgress(null);
      setError("The upload failed. Check the connection and try again.");
    };
    xhr.send(file);
  };

  if (moved) {
    return (
      <Card>
        <p className="flex items-start gap-2 text-base text-teal-800 dark:text-teal-200">
          <CheckCircle2 className="mt-1 h-5 w-5 shrink-0" />
          <span>
            Moved. This server now runs on the data from your backup.{" "}
            {signedOut ? (
              <a href="/login" className="font-semibold underline">
                Sign in with your account from the old server
              </a>
            ) : (
              st.message
            )}
          </span>
        </p>
      </Card>
    );
  }

  return (
    <>
      <Card>
        <CardTitle>Download a full backup</CardTitle>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          One file with everything on this server: {organizations.length === 1 ? organizations[0] : `${organizations.length} organizations`}, products,
          connections and saved keys, posts, emails, leads, history, pictures and videos.
        </p>
        <div className="mt-4 space-y-3">
          {exportBusy ? (
            <StatusLine st={st} offline={false} />
          ) : (
            <>
              {st.op === "export" && st.state === "failed" && <StatusLine st={st} offline={false} />}
              <button
                type="button"
                className={live.exportFile ? btnSecondary : btnPrimary}
                disabled={!ready || pending || busy}
                onClick={() =>
                  start(async () => {
                    setError("");
                    const r = await makeBackup();
                    if (!r.ok) return setError(r.message);
                    setLive((l) => ({ ...l, status: { op: "export", state: "requested", message: "Waiting for the server to start the backup" } }));
                    setPolling(true);
                  })
                }
              >
                {live.exportFile ? "Make a fresh backup" : "Make backup"}
              </button>
            </>
          )}

          {live.exportFile && !exportBusy && (
            <form method="post" action="/api/migrate/download" className="space-y-3 rounded-xl border border-stone-200 p-4 dark:border-stone-700">
              <p className="text-sm text-stone-700 dark:text-stone-300">
                Backup of the database from <strong>{when(live.exportFile.createdAt)}</strong> ({formatBytes(live.exportFile.size)} before pictures and videos
                are added). It stays on the server for a day.
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className={label} htmlFor="passphrase">
                    Passphrase for the file
                  </label>
                  <input id="passphrase" name="passphrase" type="password" autoComplete="new-password" className={input} value={p1} onChange={(e) => setP1(e.target.value)} />
                </div>
                <div>
                  <label className={label} htmlFor="passphrase2">
                    Same passphrase again
                  </label>
                  <input id="passphrase2" name="passphrase2" type="password" autoComplete="new-password" className={input} value={p2} onChange={(e) => setP2(e.target.value)} />
                </div>
              </div>
              {passError && <p className="text-xs text-red-700 dark:text-red-400">{passError}</p>}
              <label className="flex items-start gap-2 text-sm text-stone-700 dark:text-stone-300">
                <input type="checkbox" name="pause" className="mt-1" />
                <span>Pause Aura on this server after the download (tick this when moving, so the two servers do not both post and send emails).</span>
              </label>
              <p className="text-xs text-stone-500 dark:text-stone-400">
                Write the passphrase down: you need it to restore, and it cannot be recovered. At least {MIN} characters.
              </p>
              <button type="submit" className={`${btnPrimary} gap-2`} disabled={!p1 || p1 !== p2 || p1.length < MIN}>
                <Download className="h-4 w-4" /> Download
              </button>
            </form>
          )}
        </div>
      </Card>

      <Card>
        <CardTitle>Restore a backup on this server</CardTitle>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          Use this on the new server. It <strong>replaces everything on this server</strong> (accounts included) with the contents of the file. A safety copy
          of the current data is kept, and it is put back automatically if the restore does not work.
        </p>
        <div className="mt-4 space-y-3">
          {restoreBusy || (st.op === "restore" && st.state === "failed") ? <StatusLine st={st} offline={polling && offline} /> : null}

          {!restoreBusy && (
            <>
              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="file"
                  accept=".aura"
                  aria-label="Backup file"
                  className="text-sm"
                  disabled={!ready || progress !== null || busy}
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                />
                <button type="button" className={`${btnSecondary} gap-2`} disabled={!file || progress !== null || busy || !ready} onClick={upload}>
                  <Upload className="h-4 w-4" /> Upload
                </button>
                {progress !== null && <span className="text-sm text-stone-600 dark:text-stone-400">Uploading… {progress}%</span>}
              </div>

              {live.upload && (
                <div className="space-y-3 rounded-xl border border-stone-200 p-4 dark:border-stone-700">
                  <p className="text-sm text-stone-700 dark:text-stone-300">
                    Uploaded file: {formatBytes(live.upload.size)}, {when(live.upload.uploadedAt)}.
                  </p>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label className={label} htmlFor="restore-pass">
                        Passphrase of the file
                      </label>
                      <input id="restore-pass" type="password" autoComplete="off" className={input} value={rPass} onChange={(e) => setRPass(e.target.value)} />
                    </div>
                    <div>
                      <label className={label} htmlFor="restore-confirm">
                        Type REPLACE to confirm
                      </label>
                      <input id="restore-confirm" autoComplete="off" className={input} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
                    </div>
                  </div>
                  <button
                    type="button"
                    className={btnPrimary}
                    disabled={!ready || pending || busy || rPass.length < MIN || confirm.trim() !== "REPLACE"}
                    onClick={() =>
                      start(async () => {
                        setError("");
                        const r = await beginRestore({ passphrase: rPass, confirm });
                        if (!r.ok) return setError(r.message);
                        setRPass("");
                        setLive((l) => ({ ...l, status: { op: "restore", state: "running", message: "Checking the backup file" } }));
                        setPolling(true);
                      })
                    }
                  >
                    Restore and replace this server&apos;s data
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </Card>

      {error && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-400">
          {error}
        </p>
      )}

      {live.log && st.state === "failed" && (
        <Card>
          <CardTitle>Server log</CardTitle>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-xs text-stone-700 dark:text-stone-300">{live.log}</pre>
        </Card>
      )}
    </>
  );
}
