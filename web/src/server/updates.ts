import fs from "node:fs/promises";
import path from "node:path";

/**
 * Release updates: the server compares its own version with the newest GitHub release of the project, and an owner
 * or admin installs it from Settings > Updates. The app only writes a request file into a shared folder; the host's
 * aura-update unit (scripts/install-updater.sh) does the backup, checkout, rebuild and rollback, and reports progress.
 */
export const UPDATE_REPO = process.env.AURA_UPDATE_REPO || "visezion/AURA-AI";
const CHECK_EVERY_MS = 15 * 60_000; // the feed fallback keeps this safe from the API rate limit

export type Release = { tag: string; name: string; notes: string; url: string; publishedAt: string };
export type UpdateState = "idle" | "requested" | "running" | "succeeded" | "failed";
export type UpdateStatus = {
  state: UpdateState;
  from?: string;
  to?: string;
  requestedBy?: string;
  startedAt?: string;
  finishedAt?: string;
  message?: string;
};

export const updateDir = () => process.env.AURA_UPDATE_DIR || path.join(process.cwd(), ".update");
export const currentVersion = () => process.env.AURA_VERSION || "dev";

/** Numeric parts of a release tag ("v1.0.42" -> [1, 0, 42]); null for builds that are not releases ("local", "dev"). */
export function parseVersion(v: string): number[] | null {
  const m = v.trim().match(/^v?(\d+(?:\.\d+){1,3})$/);
  return m ? m[1]!.split(".").map(Number) : null;
}

/** True when `latest` is newer than `current`. A build that is not a release (local, dev, a commit) is always older. */
export function isNewer(latest: string, current: string): boolean {
  const l = parseVersion(latest);
  if (!l) return false;
  const c = parseVersion(current);
  if (!c) return latest.trim() !== current.trim();
  for (let i = 0; i < Math.max(l.length, c.length); i++) {
    const d = (l[i] ?? 0) - (c[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

type Cache = { at: number; release: Release | null; error: string | null; pending: Promise<void> | null };
const g = globalThis as unknown as { __auraReleaseCache?: Cache };
const cache: Cache = (g.__auraReleaseCache ??= { at: 0, release: null, error: null, pending: null });

const decodeEntities = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&");

/** Release notes from the feed's HTML, as the plain markdown-like text the Updates page shows. */
export function htmlToNotes(html: string): string {
  return decodeEntities(
    html
      .replace(/<h[1-6][^>]*>/gi, "## ")
      .replace(/<li[^>]*>/gi, "- ")
      .replace(/<\/(h[1-6]|li|p|ul|ol|div)>|<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^(- .*)\n\s*\n(?=- )/gm, "$1\n") // keep list items together
    .trim();
}

/**
 * Newest release from the public releases feed (github.com/<repo>/releases.atom). The feed is not subject to the
 * API's 60-requests-an-hour limit per address, which servers behind a shared address run into. Drafts never appear
 * in it; tags that are not versions (checkpoints) are ignored, and the highest version wins.
 */
export function parseReleasesFeed(xml: string): Release | null {
  let best: Release | null = null;
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1]!;
    const url = decodeEntities(e.match(/<link[^>]*href="([^"]+)"/)?.[1] ?? "");
    const tag = decodeURIComponent(url.match(/\/releases\/tag\/([^/?#]+)/)?.[1] ?? "");
    if (!parseVersion(tag)) continue;
    if (best && !isNewer(tag, best.tag)) continue;
    best = {
      tag,
      name: decodeEntities(e.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? "").trim() || tag,
      notes: htmlToNotes(decodeEntities(e.match(/<content[^>]*>([\s\S]*?)<\/content>/)?.[1] ?? "")).slice(0, 20_000),
      url,
      publishedAt: e.match(/<updated>([^<]+)<\/updated>/)?.[1] ?? "",
    };
  }
  return best;
}

async function fetchFromFeed(fetchImpl: typeof fetch): Promise<Release | null> {
  const res = await fetchImpl(`https://github.com/${UPDATE_REPO}/releases.atom`, {
    headers: { Accept: "application/atom+xml", "User-Agent": "aura-update-check" },
    signal: AbortSignal.timeout(8000),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`);
  return parseReleasesFeed(await res.text());
}

/**
 * Asks GitHub for the newest release. Uses the API (with AURA_UPDATE_TOKEN when set, for private repositories or a
 * higher limit); when the API refuses or is rate limited, falls back to the public releases feed.
 */
export async function fetchLatestRelease(fetchImpl: typeof fetch = fetch): Promise<Release | null> {
  const token = process.env.AURA_UPDATE_TOKEN;
  let res: Response;
  try {
    res = await fetchImpl(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "aura-update-check", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
  } catch (e) {
    return fetchFromFeed(fetchImpl).catch(() => Promise.reject(e));
  }
  if (res.status === 404) return null; // no release yet
  if (res.status === 403 || res.status === 429 || res.status >= 500) {
    try {
      return await fetchFromFeed(fetchImpl);
    } catch {
      throw new Error(`GitHub answered HTTP ${res.status}${res.status === 403 || res.status === 429 ? " (rate limited; try again later)" : ""}`);
    }
  }
  if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`);
  const j = (await res.json()) as { tag_name?: string; name?: string; body?: string; html_url?: string; published_at?: string; draft?: boolean; prerelease?: boolean };
  if (!j.tag_name || j.draft || j.prerelease) return null;
  return { tag: j.tag_name, name: j.name || j.tag_name, notes: (j.body ?? "").slice(0, 20_000), url: j.html_url ?? "", publishedAt: j.published_at ?? "" };
}

async function refresh(fetchImpl?: typeof fetch): Promise<void> {
  try {
    cache.release = await fetchLatestRelease(fetchImpl);
    cache.error = null;
  } catch (e) {
    cache.error = e instanceof Error ? e.message : String(e);
  } finally {
    cache.at = Date.now();
    cache.pending = null;
  }
}

/** Latest release, checked at most every 15 minutes. `wait: false` never blocks a page: it starts a check and returns what is known. */
export async function latestRelease(opts: { force?: boolean; wait?: boolean; fetchImpl?: typeof fetch } = {}): Promise<{ release: Release | null; checkedAt: number; error: string | null }> {
  const stale = opts.force || Date.now() - cache.at > CHECK_EVERY_MS;
  if (stale) cache.pending ??= refresh(opts.fetchImpl);
  if (stale && opts.wait !== false) await cache.pending;
  return { release: cache.release, checkedAt: cache.at, error: cache.error };
}

/** How long a page may wait for the very first release check after the server starts. */
const FIRST_CHECK_WAIT_MS = 2500;

/** The update a banner should announce, if any. Blocks only on the first check after a restart, and then briefly. */
export async function availableUpdate(): Promise<Release | null> {
  const first = cache.at === 0;
  await latestRelease({ wait: false });
  if (first && cache.pending) await Promise.race([cache.pending, new Promise((r) => setTimeout(r, FIRST_CHECK_WAIT_MS))]);
  const release = cache.release;
  return release && isNewer(release.tag, currentVersion()) ? release : null;
}

export function resetReleaseCache(): void {
  cache.at = 0;
  cache.release = null;
  cache.error = null;
  cache.pending = null;
}

/** Whether the host updater is installed and the app may write requests. */
export async function updaterReady(): Promise<{ ok: boolean; why: string | null }> {
  const dir = updateDir();
  try {
    await fs.access(path.join(dir, "updater-installed"));
  } catch {
    return { ok: false, why: "The updater is not installed on this server yet. Run once on the server: sudo bash web/scripts/install-updater.sh" };
  }
  try {
    await fs.access(dir, fs.constants.W_OK);
  } catch {
    return { ok: false, why: "The app cannot write to the update folder. Run sudo bash web/scripts/install-updater.sh again on the server." };
  }
  return { ok: true, why: null };
}

const readJson = async <T,>(file: string): Promise<T | null> => {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
};

/** Progress of the current or last update, as written by the host updater. */
export async function readUpdateStatus(): Promise<UpdateStatus> {
  const dir = updateDir();
  const req = await readJson<{ tag?: string; requestedBy?: string; requestedAt?: string }>(path.join(dir, "request.json"));
  if (req?.tag) return { state: "requested", to: req.tag, requestedBy: req.requestedBy, startedAt: req.requestedAt, message: "Waiting for the server's updater to start" };
  const st = await readJson<UpdateStatus>(path.join(dir, "status.json"));
  return st?.state ? st : { state: "idle" };
}

/** Last lines of the updater's log (plain text). */
export async function readUpdateLog(maxLines = 80): Promise<string> {
  try {
    const text = await fs.readFile(path.join(updateDir(), "update.log"), "utf8");
    return text.split("\n").slice(-maxLines).join("\n").trim();
  } catch {
    return "";
  }
}

/** A backup or restore (src/server/migrate) is queued or running: the host handles one request at a time. */
async function migrationBusy(): Promise<boolean> {
  const dir = updateDir();
  const req = await readJson<{ action?: string }>(path.join(dir, "request.json"));
  if (req?.action) return true;
  const st = await readJson<{ state?: string; updatedAt?: string; startedAt?: string }>(path.join(dir, "migrate", "status.json"));
  if (st?.state !== "requested" && st?.state !== "running") return false;
  const at = Date.parse(st.updatedAt ?? st.startedAt ?? "");
  return Number.isFinite(at) && Date.now() - at < 2 * 3600_000; // a status that stopped moving hours ago does not block updates
}

export type RequestResult = { ok: true; tag: string } | { ok: false; message: string };

/** Asks the host to install `tag`. Only the newest release, only when it is newer, never while an update runs. */
export async function requestUpdate(tag: string, requestedBy: string, fetchImpl?: typeof fetch): Promise<RequestResult> {
  const ready = await updaterReady();
  if (!ready.ok) return { ok: false, message: ready.why! };
  const st = await readUpdateStatus();
  if (st.state === "requested" || st.state === "running") return { ok: false, message: "An update is already in progress." };
  if (await migrationBusy()) return { ok: false, message: "A backup or restore is running (Settings › Backup & move). Try again when it has finished." };
  const { release, error } = await latestRelease({ force: true, fetchImpl });
  if (!release) return { ok: false, message: error ? `Could not check GitHub: ${error}` : "There is no release to install." };
  if (release.tag !== tag) return { ok: false, message: `A newer release (${release.tag}) appeared. Reload the page and try again.` };
  if (!isNewer(tag, currentVersion())) return { ok: false, message: `This server already runs ${currentVersion()}.` };
  const dir = updateDir();
  const body = JSON.stringify({ tag, requestedBy: requestedBy.slice(0, 120), requestedAt: new Date().toISOString() });
  const tmp = path.join(dir, `.request-${process.pid}.tmp`);
  await fs.writeFile(tmp, `${body}\n`, { mode: 0o640 });
  await fs.rename(tmp, path.join(dir, "request.json")); // atomic: the host never sees half a file
  return { ok: true, tag };
}
