import fs from "node:fs/promises";
import { fluxImage, type ImageGenKeys } from "../media/flux";
import { aiVideoFirst, clipSeconds, type AiVideoMode } from "../media/ai-video";
import path from "node:path";
import { safeFetchBytes } from "../safe-fetch";

/**
 * Real pictures for the news Shorts, only from sources whose licence allows use in a video without asking:
 * - Pexels and Pixabay: free stock video and photos (their licences allow commercial use and changes; credit is
 *   given anyway). Each needs a free API key saved in Settings › News Shorts.
 * - Wikimedia Commons: photos of the people, places and organisations in the story, only when public domain, CC0 or
 *   CC BY (share-alike and non-commercial licences are skipped), credited in the description. No key needed.
 * News photos and footage from the outlets are never used: they belong to the outlets.
 *
 * Stock footage illustrates a sentence; it does not show the event itself, so the video labels it "Illustrative
 * footage" on screen.
 */
export type FootageKeys = { pexels?: string; pixabay?: string; imageGen?: ImageGenKeys };
export type ShotWant = {
  /** A generic scene to search stock footage for, e.g. "city fireworks night". */
  scene: string;
  /** A named person, place or organisation, for a Wikimedia Commons photo. */
  subject?: string;
  /** How long the shot is on screen. */
  seconds: number;
  /** The sentence spoken over the shot (for the picture check). */
  say?: string;
};
export type ShotSource = "pexels" | "pixabay" | "commons" | "openverse" | "nasa" | "ai" | "aivideo";
export type Shot = {
  kind: "video" | "image";
  file: string;
  source: ShotSource;
  /** Short credit drawn on the video. */
  credit: string;
  /** Line for the video description. */
  attribution: string;
  /** Stock footage that illustrates rather than shows the story. */
  illustrative: boolean;
  /** Clip length in seconds (videos). */
  duration?: number;
  /** File type of a video download (Commons serves WebM). */
  ext?: string;
  /** A wide photo: shown whole over a blurred copy instead of cropped to vertical. */
  landscape?: boolean;
  /** Seconds into a video to start from (a clip shown a second time starts elsewhere). */
  skip?: number;
  /** The lead photo of the subject's own Wikipedia article: known to show the subject, so it skips the picture check. */
  trusted?: boolean;
};
export type Candidate = Omit<Shot, "file"> & { id: string; url: string; ext: string };

const API_TIMEOUT_MS = 15_000;
const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
/**
 * Wikimedia asks automated clients to name themselves with a way to reach the operator (and throttles anonymous-
 * looking ones first): the server's public address, else the project's home page.
 */
function userAgent(): string {
  const base = (process.env.AURA_PUBLIC_URL ?? "").replace(/\/+$/, "");
  const contact = /^https:\/\//.test(base) && !/localhost|127\.0\.0\.1/.test(base) ? base : `https://github.com/${process.env.AURA_UPDATE_REPO || "visezion/AURA-AI"}`;
  return `AuraBot/1.0 (${contact}; news shorts footage) node-fetch`;
}
const UA = userAgent();
const VIDEO_DOWNLOAD_TYPES = ["video/mp4", "video/webm", "video/ogg"];

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

async function getJson<T>(fetcher: Fetcher, url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<T | null> {
  const timeout = AbortSignal.timeout(API_TIMEOUT_MS);
  try {
    const res = await fetcher(url, { headers: { "User-Agent": UA, Accept: "application/json", ...headers }, signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

const clean = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/\s+/g, " ").trim();

// ---------- Pexels ----------

type PexelsFile = { quality?: string; file_type?: string; width?: number; height?: number; link?: string };
type PexelsVideo = { id: number; duration?: number; url?: string; user?: { name?: string }; video_files?: PexelsFile[] };
type PexelsPhoto = { id: number; url?: string; photographer?: string; src?: { large2x?: string; portrait?: string; original?: string } };

/** The file closest to 1080x1920: portrait first, at least 720 wide, never above 4K. */
export function bestPexelsFile(files: PexelsFile[]): PexelsFile | null {
  const ok = files.filter((f) => f.link && (f.file_type ?? "video/mp4") === "video/mp4" && (f.width ?? 0) >= 720 && (f.height ?? 0) >= 720 && (f.height ?? 0) <= 2160 && (f.width ?? 0) <= 3840);
  const score = (f: PexelsFile) => ((f.height ?? 0) >= (f.width ?? 0) ? 0 : 1000) + Math.abs((f.height ?? 0) - 1920) / 10;
  return ok.sort((a, b) => score(a) - score(b))[0] ?? null;
}

export async function pexelsVideos(key: string, query: string, fetcher: Fetcher, signal?: AbortSignal): Promise<Candidate[]> {
  const j = await getJson<{ videos?: PexelsVideo[] }>(fetcher, `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&orientation=portrait&size=medium&per_page=8`, { Authorization: key }, signal);
  return (j?.videos ?? []).flatMap((v) => {
    const f = bestPexelsFile(v.video_files ?? []);
    if (!f?.link) return [];
    const who = clean(v.user?.name ?? "") || "Pexels";
    return [{ id: `pexels-v-${v.id}`, url: f.link, ext: "mp4", kind: "video" as const, source: "pexels" as const, credit: "Illustrative footage · Pexels", attribution: `Video by ${who} on Pexels${v.url ? ` (${v.url})` : ""}`, illustrative: true, duration: v.duration }];
  });
}

export async function pexelsPhotos(key: string, query: string, fetcher: Fetcher, signal?: AbortSignal): Promise<Candidate[]> {
  const j = await getJson<{ photos?: PexelsPhoto[] }>(fetcher, `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&orientation=portrait&per_page=6`, { Authorization: key }, signal);
  return (j?.photos ?? []).flatMap((p) => {
    const url = p.src?.large2x ?? p.src?.portrait ?? p.src?.original;
    if (!url) return [];
    const who = clean(p.photographer ?? "") || "Pexels";
    return [{ id: `pexels-p-${p.id}`, url, ext: "jpg", kind: "image" as const, source: "pexels" as const, credit: "Illustrative photo · Pexels", attribution: `Photo by ${who} on Pexels${p.url ? ` (${p.url})` : ""}`, illustrative: true }];
  });
}

// ---------- Pixabay ----------

type PixabayFile = { url?: string; width?: number; height?: number; size?: number };
type PixabayVideo = { id: number; pageURL?: string; user?: string; duration?: number; videos?: { large?: PixabayFile; medium?: PixabayFile; small?: PixabayFile } };

export async function pixabayVideos(key: string, query: string, fetcher: Fetcher, signal?: AbortSignal): Promise<Candidate[]> {
  const j = await getJson<{ hits?: PixabayVideo[] }>(fetcher, `https://pixabay.com/api/videos/?key=${encodeURIComponent(key)}&q=${encodeURIComponent(query.slice(0, 100))}&safesearch=true&per_page=8`, {}, signal);
  return (j?.hits ?? []).flatMap((v) => {
    const files = [v.videos?.large, v.videos?.medium, v.videos?.small].filter((f): f is PixabayFile => !!f?.url && (f.height ?? 0) >= 720 && (f.size ?? 0) <= MAX_VIDEO_BYTES);
    const f = files.sort((a, b) => Math.abs((a.height ?? 0) - 1920) - Math.abs((b.height ?? 0) - 1920))[0];
    if (!f?.url) return [];
    const who = clean(v.user ?? "") || "Pixabay";
    return [{ id: `pixabay-v-${v.id}`, url: f.url, ext: "mp4", kind: "video" as const, source: "pixabay" as const, credit: "Illustrative footage · Pixabay", attribution: `Video by ${who} on Pixabay${v.pageURL ? ` (${v.pageURL})` : ""}`, illustrative: true, duration: v.duration }];
  });
}

// ---------- Wikimedia Commons ----------

type CommonsPage = {
  title?: string;
  imageinfo?: { thumburl?: string; url?: string; width?: number; height?: number; mime?: string; descriptionurl?: string; extmetadata?: Record<string, { value?: string }> }[];
};

/** Licences that allow use in a video without share-alike or non-commercial terms. */
export function commonsLicenceOk(name: string): boolean {
  const n = name.trim().toLowerCase();
  if (!n || /\b(sa|nc|nd)\b|share.?alike|non.?commercial|no.?deriv|fair use|copyrighted/.test(n)) return false;
  return /^(cc0|public domain|pd\b|pd-|cc by \d|cc-by-\d|cc by$|attribution$)/.test(n);
}

const nameWords = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w.length >= 3);

const COMMONS_API = "https://commons.wikimedia.org/w/api.php?action=query&format=json&formatversion=2&prop=imageinfo&iiprop=url|size|mime|extmetadata&iiurlwidth=1600";

/** The Commons file name in an upload.wikimedia.org address (original or thumbnail), or null for a local, non-free file. */
export function commonsFileName(src: string): string | null {
  try {
    const m = new URL(src).pathname.match(/\/wikipedia\/commons\/(?:thumb\/)?[0-9a-f]\/[0-9a-f]{2}\/([^/]+)/);
    return m ? decodeURIComponent(m[1]!) : null;
  } catch {
    return null;
  }
}

/**
 * The lead photo of the subject's Wikipedia article: the right person or place, unlike a file-name search. Only files
 * hosted on Commons qualify (images uploaded to Wikipedia itself are usually non-free), and only under a free licence.
 */
export async function wikipediaPhoto(subject: string, fetcher: Fetcher, signal?: AbortSignal): Promise<Candidate[]> {
  const page = subject.trim().replace(/\s+/g, "_").slice(0, 100);
  if (!page) return [];
  const sum = await getJson<{ type?: string; originalimage?: { source?: string } }>(fetcher, `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(page)}?redirect=true`, {}, signal);
  const file = sum && sum.type !== "disambiguation" && sum.originalimage?.source ? commonsFileName(sum.originalimage.source) : null;
  if (!file) return [];
  const j = await getJson<{ query?: { pages?: CommonsPage[] } }>(fetcher, `${COMMONS_API}&titles=${encodeURIComponent(`File:${file}`)}`, {}, signal);
  return commonsCandidates(j?.query?.pages ?? [], subject, false, false).map((c) => ({ ...c, trusted: true }));
}

export async function commonsPhotos(query: string, fetcher: Fetcher, signal?: AbortSignal, opts: { mustMatch?: boolean; retryMs?: number } = {}): Promise<Candidate[]> {
  const q = `${query.slice(0, 80)} filetype:bitmap`;
  const url = `${COMMONS_API}&generator=search&gsrnamespace=6&gsrlimit=12&gsrsearch=${encodeURIComponent(q)}`;
  type Answer = { query?: { pages?: CommonsPage[] }; error?: { code?: string } };
  let j = await getJson<Answer>(fetcher, url, {}, signal);
  // Commons' search sometimes answers "too busy": try once more after a short pause.
  for (let i = 0; i < 2 && j?.error?.code?.includes("too-busy"); i++) {
    await new Promise((r) => setTimeout(r, (opts.retryMs ?? 2000) * (i + 1)));
    j = await getJson<Answer>(fetcher, url, {}, signal);
  }
  // A named subject's photo shows that subject; a scene search only illustrates the sentence.
  return commonsCandidates(j?.query?.pages ?? [], query, !!opts.mustMatch, !opts.mustMatch);
}

type CommonsVideoPage = {
  title?: string;
  videoinfo?: {
    url?: string;
    size?: number;
    width?: number;
    height?: number;
    duration?: number;
    mime?: string;
    descriptionurl?: string;
    extmetadata?: Record<string, { value?: string }>;
    derivatives?: { src?: string; type?: string; width?: number; height?: number }[];
  }[];
};

/** The Commons copy of a video closest to 1080 tall (its ready-made WebM or MP4 versions, else a small original). */
export function bestCommonsVideo(v: NonNullable<CommonsVideoPage["videoinfo"]>[number]): { url: string; ext: string } | null {
  const ok = (type = "") => /^video\/(webm|mp4)/.test(type);
  const ders = (v.derivatives ?? []).filter((d) => d.src && ok(d.type) && (d.height ?? 0) >= 480 && (d.height ?? 0) <= 1440);
  const best = ders.sort((a, b) => Math.abs((a.height ?? 0) - 1080) - Math.abs((b.height ?? 0) - 1080))[0];
  if (best?.src) return { url: best.src, ext: /mp4/.test(best.type ?? "") ? "mp4" : "webm" };
  if (v.url && ok(v.mime) && (v.size ?? Infinity) <= MAX_VIDEO_BYTES && (v.height ?? 0) >= 480) return { url: v.url, ext: /mp4/.test(v.mime ?? "") ? "mp4" : "webm" };
  return null;
}

/** Freely licensed video clips on Wikimedia Commons: stock footage that needs no key. */
export async function commonsVideos(query: string, fetcher: Fetcher, signal?: AbortSignal, opts: { retryMs?: number } = {}): Promise<Candidate[]> {
  const url =
    "https://commons.wikimedia.org/w/api.php?action=query&format=json&formatversion=2&generator=search&gsrnamespace=6&gsrlimit=10" +
    `&gsrsearch=${encodeURIComponent(`${query.slice(0, 80)} filetype:video`)}&prop=videoinfo&viprop=url|size|mime|extmetadata|derivatives`;
  type Answer = { query?: { pages?: CommonsVideoPage[] }; error?: { code?: string } };
  let j = await getJson<Answer>(fetcher, url, {}, signal);
  for (let i = 0; i < 2 && j?.error?.code?.includes("too-busy"); i++) {
    await new Promise((r) => setTimeout(r, (opts.retryMs ?? 2000) * (i + 1)));
    j = await getJson<Answer>(fetcher, url, {}, signal);
  }
  return (j?.query?.pages ?? []).flatMap((p) => {
    const v = p.videoinfo?.[0];
    const licence = clean(v?.extmetadata?.LicenseShortName?.value ?? "");
    if (!v || !commonsLicenceOk(licence) || (v.duration ?? 0) < 3) return [];
    if (!relevantTo(query, `${p.title ?? ""} ${clean(v.extmetadata?.Categories?.value ?? "")}`)) return [];
    const file = bestCommonsVideo(v);
    if (!file) return [];
    const artist = clean(v.extmetadata?.Artist?.value ?? "").slice(0, 80) || "unknown author";
    return [{ id: `commons-v-${p.title}`, url: file.url, ext: file.ext, kind: "video" as const, source: "commons" as const, credit: "Illustrative footage · Wikimedia Commons", attribution: `Video by ${artist}, ${licence}, via Wikimedia Commons${v.descriptionurl ? ` (${v.descriptionurl})` : ""}`, illustrative: true, duration: v.duration }];
  });
}

/**
 * True when a file is about the search: one of the search's words (or its stem: "celebrating" matches "celebration")
 * is in the file name or its categories. Commons search also matches words deep in a description, which brought
 * clips that had nothing to do with the sentence.
 */
export function relevantTo(query: string, text: string): boolean {
  const want = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4 && !SEARCH_FILLER.has(w));
  if (!want.length) return true;
  const have = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3);
  return want.some((w) => have.some((h) => h.slice(0, 5) === w.slice(0, 5)));
}
const SEARCH_FILLER = new Set(["with", "from", "that", "this", "over", "into", "near", "view", "shot", "scene", "footage", "stock", "aerial", "close"]);

function commonsCandidates(pages: CommonsPage[], query: string, mustMatch: boolean, illustrative: boolean): Candidate[] {
  const words = nameWords(query);
  const opts = { mustMatch };
  return pages.flatMap((p) => {
    const info = p.imageinfo?.[0];
    const meta = info?.extmetadata ?? {};
    const licence = clean(meta.LicenseShortName?.value ?? "");
    const src = info?.thumburl ?? info?.url;
    if (!info || !src || !commonsLicenceOk(licence) || !IMAGE_TYPES.includes(info.mime ?? "") || (info.width ?? 0) < 700 || (info.height ?? 0) < 500) return [];
    // A photo of a named subject must carry the whole name in its file name: Commons search also matches files that
    // only mention it, and a photo of the wrong person must never be shown.
    const title = (p.title ?? "").toLowerCase();
    if (opts.mustMatch && (!words.length || !words.every((w) => title.includes(w)))) return [];
    if (!opts.mustMatch && !relevantTo(query, `${p.title ?? ""} ${clean(meta.Categories?.value ?? "")}`)) return [];
    const artist = clean(meta.Artist?.value ?? "").slice(0, 80) || "unknown author";
    const page = info.descriptionurl ?? "";
    const ext = (info.mime ?? "image/jpeg").split("/")[1]!.replace("jpeg", "jpg");
    return [{ id: `commons-${p.title}`, url: src, ext, kind: "image" as const, source: "commons" as const, credit: illustrative ? `Illustrative photo · Wikimedia Commons · ${licence}` : `Photo: ${artist.slice(0, 40)} · Wikimedia Commons · ${licence}`, attribution: `Photo by ${artist}, ${licence}, via Wikimedia Commons${page ? ` (${page})` : ""}`, illustrative, landscape: (info.width ?? 0) > (info.height ?? 0) * 0.8 }];
  });
}

// ---------- Pixabay photos ----------

type PixabayPhoto = { id: number; pageURL?: string; user?: string; largeImageURL?: string; imageWidth?: number; imageHeight?: number };

/** Pixabay photos (free for commercial use, no attribution needed; credited anyway). Downloaded, never hotlinked. */
export async function pixabayPhotos(key: string, query: string, fetcher: Fetcher, signal?: AbortSignal): Promise<Candidate[]> {
  const j = await getJson<{ hits?: PixabayPhoto[] }>(fetcher, `https://pixabay.com/api/?key=${encodeURIComponent(key)}&q=${encodeURIComponent(query.slice(0, 100))}&image_type=photo&safesearch=true&per_page=8`, {}, signal);
  return (j?.hits ?? []).flatMap((p) => {
    if (!p.largeImageURL || (p.imageWidth ?? 0) < 700) return [];
    const who = clean(p.user ?? "") || "Pixabay";
    return [{ id: `pixabay-p-${p.id}`, url: p.largeImageURL, ext: "jpg", kind: "image" as const, source: "pixabay" as const, credit: "Illustrative photo · Pixabay", attribution: `Photo by ${who} on Pixabay${p.pageURL ? ` (${p.pageURL})` : ""}`, illustrative: true, landscape: (p.imageWidth ?? 0) > (p.imageHeight ?? 0) * 0.8 }];
  });
}

// ---------- Openverse ----------

type OpenverseImage = { id: string; title?: string; url?: string; creator?: string; license?: string; license_version?: string; foreign_landing_url?: string; width?: number; height?: number; filetype?: string; source?: string; tags?: { name?: string }[] };

/** Openverse licence code to a short name; only licences that allow commercial use without share-alike terms. */
export function openverseLicence(code: string | undefined, version: string | undefined): string | null {
  if (code === "cc0") return "CC0";
  if (code === "pdm") return "Public domain";
  if (code === "by") return `CC BY${version ? ` ${version}` : ""}`;
  return null;
}

/**
 * Freely licensed photos from Openverse (no key): Flickr, museums, Wikimedia and other open collections, filtered to
 * CC0, public domain and CC BY, and to photos whose title or tags share a word with the search.
 */
export async function openversePhotos(query: string, fetcher: Fetcher, signal?: AbortSignal): Promise<Candidate[]> {
  const j = await getJson<{ results?: OpenverseImage[] }>(fetcher, `https://api.openverse.org/v1/images/?q=${encodeURIComponent(query.slice(0, 100))}&license=cc0,pdm,by&mature=false&page_size=12`, {}, signal);
  return (j?.results ?? []).flatMap((r) => {
    const licence = openverseLicence(r.license, r.license_version);
    const ext = (r.filetype ?? (r.url ?? "").split(".").pop() ?? "").toLowerCase().replace("jpeg", "jpg");
    if (!licence || !r.url || !["jpg", "png"].includes(ext) || (r.width ?? 1000) < 700 || (r.height ?? 1000) < 500) return [];
    if (!relevantTo(query, `${r.title ?? ""} ${(r.tags ?? []).map((t) => t.name ?? "").join(" ")}`)) return [];
    const who = clean(r.creator ?? "").slice(0, 80) || "unknown author";
    const from = clean(r.source ?? "").replace(/_/g, " ");
    // Through Openverse's own image proxy: some hosts (Flickr) refuse direct downloads from servers.
    return [{ id: `openverse-${r.id}`, url: `https://api.openverse.org/v1/images/${encodeURIComponent(r.id)}/thumb/?full_size=true`, ext: "jpg", kind: "image" as const, source: "openverse" as const, credit: `Illustrative photo · ${licence}`, attribution: `Photo by ${who}, ${licence}, via Openverse${from ? ` (${from})` : ""}${r.foreign_landing_url ? ` (${r.foreign_landing_url})` : ""}`, illustrative: true, landscape: (r.width ?? 0) > (r.height ?? 0) * 0.8 }];
  });
}

// ---------- NASA ----------

type NasaLink = { href?: string; render?: string; width?: number; height?: number };
type NasaItem = { data?: { title?: string; description?: string; nasa_id?: string; keywords?: string[]; media_type?: string }[]; links?: NasaLink[] };

/** The smallest listed size at least 720 wide (never above 2400); older answers list only a thumbnail, whose medium size is used. */
export function bestNasaLink(links: NasaLink[]): NasaLink | null {
  const sized = links.filter((l) => l.href && (l.render ?? "image") === "image" && (l.width ?? 0) >= 720 && (l.width ?? 0) <= 2400 && /\.jpe?g$/i.test(l.href));
  if (sized.length) return sized.sort((a, b) => (a.width ?? 0) - (b.width ?? 0))[0]!;
  const thumb = links.find((l) => l.href && /~thumb\.jpg$/i.test(l.href));
  return thumb ? { href: thumb.href!.replace(/~thumb\.jpg$/i, "~medium.jpg") } : null;
}

/** NASA's image library (public domain, no key): space, Earth, aviation and science pictures that match the search words. */
export async function nasaPhotos(query: string, fetcher: Fetcher, signal?: AbortSignal): Promise<Candidate[]> {
  const j = await getJson<{ collection?: { items?: NasaItem[] } }>(fetcher, `https://images-api.nasa.gov/search?q=${encodeURIComponent(query.slice(0, 100))}&media_type=image&page_size=10`, {}, signal);
  return (j?.collection?.items ?? []).flatMap((it) => {
    const d = it.data?.[0];
    const link = bestNasaLink(it.links ?? []);
    if (!d?.nasa_id || !link?.href) return [];
    if (!relevantTo(query, `${d.title ?? ""} ${(d.keywords ?? []).join(" ")}`)) return [];
    return [{ id: `nasa-${d.nasa_id}`, url: link.href, ext: "jpg", kind: "image" as const, source: "nasa" as const, credit: "Photo: NASA", attribution: `${clean(d.title ?? "Image").slice(0, 80)}, NASA (public domain) (https://images.nasa.gov/details/${encodeURIComponent(d.nasa_id)})`, illustrative: true, landscape: !link.height || (link.width ?? 0) > link.height * 0.8 }];
  });
}

// ---------- AI-made stills ----------

/**
 * A last-resort still made by an AI image model for a sentence no real picture fits: an editorial illustration (never a
 * photo-real scene, so it cannot pass for news footage), labelled "AI-generated image" on screen.
 */
export function aiCandidate(want: ShotWant): Candidate {
  const scene = want.scene.trim().slice(0, 80);
  return { id: `ai-${scene.toLowerCase()}`, url: `flux:${scene}`, ext: "jpg", kind: "image", source: "ai", credit: "AI-generated image", attribution: "Illustration generated with AI (FLUX.1 schnell)", illustrative: true, landscape: true };
}
export const aiPrompt = (scene: string) => `Editorial illustration of ${scene}, modern flat digital painting, soft cinematic light, muted rich colours, no people's faces`;

// ---------- choosing and downloading ----------

/** Looks at the chosen shots and returns the indexes of those that do not fit their sentence. */
export type ShotJudge = (items: { index: number; shot: Shot; want: ShotWant }[]) => Promise<Set<number>>;
/** AI-generated video clips: which mode, and the maker (which keeps to the daily cap and records the cost). */
export type AiVideoPlan = { mode: AiVideoMode; make: (scene: string, seconds: number) => Promise<Uint8Array | null> };
export type FootagePlan = { keys: FootageKeys; fetcher?: Fetcher; signal?: AbortSignal; download?: (c: Candidate, file: string) => Promise<void>; retryMs?: number; judge?: ShotJudge; aiVideo?: AiVideoPlan };
/** Times a rejected shot is replaced by the next candidate before it is left out. */
export const JUDGE_ROUNDS = 2;

/** Candidates for one shot, best first: a photo of the named subject, then stock video, then stock and Commons photos. */
export async function candidatesFor(want: ShotWant, plan: FootagePlan): Promise<Candidate[]> {
  const fetcher = plan.fetcher ?? ((u: string, i?: RequestInit) => fetch(u, i));
  const out: Candidate[] = [];
  const scene = want.scene.trim();
  if (want.subject?.trim()) {
    const lead = await wikipediaPhoto(want.subject, fetcher, plan.signal);
    out.push(...(lead.length ? lead : (await commonsPhotos(want.subject.trim(), fetcher, plan.signal, { mustMatch: true, retryMs: plan.retryMs })).slice(0, 3)));
  }
  if (scene && plan.keys.pexels) out.push(...(await pexelsVideos(plan.keys.pexels, scene, fetcher, plan.signal)));
  if (scene && plan.keys.pixabay) out.push(...(await pixabayVideos(plan.keys.pixabay, scene, fetcher, plan.signal)));
  // Long enough clips first among the videos, so a clip rarely has to loop.
  const enough = (c: Candidate) => (c.kind === "video" && (c.duration ?? 0) + 0.5 < want.seconds ? 1 : 0);
  // No stock-video key, or nothing found: freely licensed clips from Wikimedia Commons.
  if (scene && !out.some((c) => c.kind === "video")) out.push(...(await commonsVideos(scene, fetcher, plan.signal, { retryMs: plan.retryMs })).slice(0, 4));
  const subjectPhotos = out.filter((c) => c.source === "commons" && c.kind === "image");
  const videos = out.filter((c) => c.kind === "video").sort((a, b) => enough(a) - enough(b));
  const rest: Candidate[] = [];
  if (scene && plan.keys.pexels) rest.push(...(await pexelsPhotos(plan.keys.pexels, scene, fetcher, plan.signal)));
  if (scene && !videos.length && !rest.length) rest.push(...(await commonsPhotos(scene, fetcher, plan.signal, { retryMs: plan.retryMs })).slice(0, 3));
  return [...subjectPhotos, ...videos, ...rest];
}

async function defaultDownload(c: Candidate, file: string, signal?: AbortSignal, keys?: FootageKeys): Promise<void> {
  if (c.source === "ai") {
    const bytes = keys?.imageGen ? await fluxImage(keys.imageGen, aiPrompt(c.url.replace(/^flux:/, "")), { signal }) : null;
    if (!bytes) throw new Error("No AI picture.");
    await fs.writeFile(file, bytes);
    return;
  }
  const r = await safeFetchBytes(c.url, {
    types: c.kind === "video" ? VIDEO_DOWNLOAD_TYPES : IMAGE_TYPES,
    maxBytes: c.kind === "video" ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES,
    timeoutMs: c.kind === "video" ? 90_000 : 30_000,
    userAgent: UA,
    signal,
  });
  await fs.writeFile(file, r.bytes);
}

/**
 * More pictures for a shot when the first sources have nothing (left) that fits: Openverse, Pixabay photos and NASA,
 * then an AI-made illustration when a Cloudflare Workers AI token is saved.
 */
export async function moreCandidatesFor(want: ShotWant, plan: FootagePlan): Promise<Candidate[]> {
  const fetcher = plan.fetcher ?? ((u: string, i?: RequestInit) => fetch(u, i));
  const scene = want.scene.trim();
  if (!scene) return [];
  const out: Candidate[] = [];
  const add = async (p: Promise<Candidate[]>) => out.push(...(await p.catch(() => [] as Candidate[])).slice(0, 4));
  await add(openversePhotos(scene, fetcher, plan.signal));
  if (plan.keys.pixabay) await add(pixabayPhotos(plan.keys.pixabay, scene, fetcher, plan.signal));
  await add(nasaPhotos(scene, fetcher, plan.signal));
  // With AI video on, a sentence no real picture fits gets an AI clip instead of an AI still.
  if (plan.keys.imageGen && !(plan.aiVideo && plan.aiVideo.mode !== "off")) out.push(aiCandidate(want));
  return out;
}

/**
 * One shot per want, downloaded into `dir`. A clip or photo is never used twice in one video. With a judge, every
 * shot is looked at next to its sentence; a shot that does not fit is replaced by the next candidate (up to
 * JUDGE_ROUNDS times) and otherwise left out. A sentence with nothing suitable gets null (the renderer then borrows a
 * neighbouring shot or uses the story's colour background). Never throws.
 */
export async function gatherFootage(wants: ShotWant[], dir: string, plan: FootagePlan): Promise<(Shot | null)[]> {
  const used = new Set<string>();
  // Shots of the same sentence share one search (the second shot takes the next picture found).
  const searched = new Map<string, Candidate[]>();
  const tried = wants.map(() => new Set<string>());
  const extended = new Set<string>();
  let round = 0;
  const ai = plan.aiVideo && plan.aiVideo.mode !== "off" ? plan.aiVideo : null;
  const aiFirst = ai ? aiVideoFirst(ai.mode, wants) : new Set<number>();
  const aiTried = new Set<number>();
  /** An AI-generated clip of the sentence's scene (each sentence asks at most once per video). */
  const aiClip = async (i: number, want: ShotWant): Promise<Shot | null> => {
    if (!ai || aiTried.has(i) || !want.scene.trim()) return null;
    aiTried.add(i);
    try {
      const bytes = await ai.make(want.scene, want.seconds);
      if (!bytes) return null;
      const file = path.join(dir, `shot${i}-ai.mp4`);
      await fs.writeFile(file, bytes);
      return { kind: "video", file, source: "aivideo", credit: "AI-generated video", attribution: "Illustrative clip generated with AI (Pruna P-Video)", illustrative: true, duration: clipSeconds(want.seconds) };
    } catch {
      return null;
    }
  };
  const pick = async (i: number, want: ShotWant): Promise<Shot | null> => {
    if (aiFirst.has(i)) {
      const clip = await aiClip(i, want);
      if (clip) return clip;
    }
    try {
      const key = `${want.scene.trim().toLowerCase()}|${want.subject?.trim().toLowerCase() ?? ""}`;
      let list = searched.get(key);
      if (!list) {
        list = await candidatesFor(want, plan);
        searched.set(key, list);
      }
      const open = () => list!.filter((c) => !used.has(c.id) && !tried[i]!.has(c.id));
      // Try what is left; when none of it downloads (or nothing is left), search the wider sources once and try again.
      for (let pass = 0; pass < 2; pass++) {
        if (pass === 1 || !open().length) {
          if (extended.has(key)) break;
          extended.add(key);
          list.push(...(await moreCandidatesFor(want, plan)).filter((c) => !list!.some((x) => x.id === c.id)));
        }
        for (const c of open()) {
          tried[i]!.add(c.id);
          const file = path.join(dir, round ? `shot${i}-${round}.${c.ext}` : `shot${i}.${c.ext}`);
          try {
            await (plan.download ? plan.download(c, file) : defaultDownload(c, file, plan.signal, plan.keys));
          } catch {
            continue;
          }
          used.add(c.id);
          return { kind: c.kind, file, source: c.source, credit: c.credit, attribution: c.attribution, illustrative: c.illustrative, ...(c.duration ? { duration: c.duration } : {}), ...(c.landscape ? { landscape: true } : {}), ...(c.trusted ? { trusted: true } : {}) };
        }
      }
    } catch {
      // nothing for this one
    }
    // Nothing real fits: an AI clip when AI video is on (any mode but off).
    return aiClip(i, want);
  };
  const shots: (Shot | null)[] = [];
  for (const [i, want] of wants.entries()) shots.push(await pick(i, want));
  if (!plan.judge) return shots;

  let open = shots.map((s, i) => (s && !s.trusted ? i : -1)).filter((i) => i >= 0);
  for (round = 1; open.length && round <= JUDGE_ROUNDS + 1; round++) {
    let rejected: Set<number>;
    try {
      rejected = await plan.judge(open.map((i) => ({ index: i, shot: shots[i]!, want: wants[i]! })));
    } catch {
      break;
    }
    const again: number[] = [];
    for (const i of open) {
      if (!rejected.has(i)) continue;
      // The last round only judges; a shot still rejected then is left out.
      shots[i] = round <= JUDGE_ROUNDS ? await pick(i, wants[i]!) : null;
      if (shots[i] && !shots[i]!.trusted) again.push(i);
    }
    open = again;
  }
  return shots;
}

/** Description lines crediting every picture used, without repeats. */
export function footageCredits(shots: (Shot | null)[]): string[] {
  return [...new Set(shots.filter((s): s is Shot => !!s).map((s) => s.attribution))];
}

/** Downloads a photo candidate for drawing in an image (JPEG or PNG only: the image renderer cannot draw WebP). */
export async function photoBytes(c: Candidate, signal?: AbortSignal): Promise<{ bytes: Uint8Array; type: string }> {
  const r = await safeFetchBytes(c.url, { types: ["image/jpeg", "image/png"], maxBytes: MAX_IMAGE_BYTES, timeoutMs: 30_000, userAgent: UA, signal });
  return { bytes: r.bytes, type: r.contentType };
}
