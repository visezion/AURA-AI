"use client";

import {
  AlertTriangle,
  ArrowUp,
  BellRing,
  Bot,
  CalendarClock,
  Coins,
  Headphones,
  History,
  Kanban,
  Mail,
  Mic,
  MicOff,
  Play,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Users,
  Volume2,
  VolumeX,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, useTransition, type ReactNode } from "react";
import type { AssistantMessage } from "@/db/schema";
import { askAgents, briefMe, clearAssistantHistory } from "./actions";
import css from "./talk.module.css";

export type Msg = { id: number | string; role: "user" | "assistant"; content: string; mode: string | null; note: string | null; kind: string | null; at: string };

const QUICK: { label: string; prompt: string }[] = [
  { label: "What's waiting or blocked?", prompt: "What is waiting for me or blocked right now, and why?" },
  { label: "What did we publish?", prompt: "What did we publish in this period? Also list posts that failed and why." },
  { label: "How are our followers?", prompt: "How are our social accounts growing? Followers per account and what is working." },
  { label: "Outreach status", prompt: "What is the outreach status? Include the readiness gate and any blockers." },
  { label: "Spending", prompt: "How much AI have we spent versus the budget, and were any AI calls blocked?" },
];

/** Small facts shown beside the conversation, loaded by the page. */
export type Glance = {
  followers: number | null;
  followers7d: number | null;
  published24h: number;
  scheduled: number;
  nextPostAt: string | null;
  waiting: number;
  workerAlive: boolean;
};

const field =
  "w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-900 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100";
const iconBtn =
  "inline-flex size-9 items-center justify-center rounded-lg text-stone-500 hover:bg-stone-100 hover:text-stone-800 disabled:opacity-40 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100";
const iconOn = "bg-teal-50 text-teal-700 dark:bg-teal-950 dark:text-teal-300";
const card = "rounded-2xl border border-stone-200 bg-white shadow-sm dark:border-stone-800 dark:bg-stone-900";

/* Brief and report formatting: known section labels become headed blocks, "- " lines become lists. Text only, never HTML. */
const SECTIONS: Record<string, { icon: LucideIcon; tone: "teal" | "amber" }> = {
  headline: { icon: Sparkles, tone: "teal" },
  "what happened": { icon: History, tone: "teal" },
  audience: { icon: Users, tone: "teal" },
  "coming up": { icon: CalendarClock, tone: "teal" },
  "needs you": { icon: BellRing, tone: "amber" },
  "waiting or blocked": { icon: AlertTriangle, tone: "amber" },
  "agent activity": { icon: Bot, tone: "teal" },
  posts: { icon: Send, tone: "teal" },
  outreach: { icon: Mail, tone: "teal" },
  "ai spend": { icon: Coins, tone: "teal" },
  pipeline: { icon: Kanban, tone: "teal" },
};
type Block = { title: string | null; items: { li: boolean; text: string }[] };

export function parseRich(text: string): Block[] {
  const blocks: Block[] = [{ title: null, items: [] }];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\*\*/g, "").replace(/^#+\s*/, "").trim();
    if (!line) continue;
    const labelled = line.match(/^(?:\d+\.\s*)?([A-Za-z][A-Za-z ]{1,24}?)\s*:\s*(.*)$/);
    const exact = SECTIONS[line.replace(/:$/, "").toLowerCase()] ? line.replace(/:$/, "") : null;
    if (exact || (labelled && SECTIONS[labelled[1]!.toLowerCase()])) {
      const title = exact ?? labelled![1]!;
      const rest = exact ? "" : labelled![2]!.trim();
      blocks.push({ title, items: rest ? [{ li: false, text: rest }] : [] });
      continue;
    }
    const bullet = line.match(/^(?:[-•*]|\d+\.)\s+(.*)$/);
    blocks[blocks.length - 1]!.items.push(bullet ? { li: true, text: bullet[1]! } : { li: false, text: line });
  }
  return blocks.filter((b) => b.title || b.items.length);
}

function Rich({ text }: { text: string }) {
  const blocks = parseRich(text);
  return (
    <div className="space-y-3">
      {blocks.map((b, i) => {
        const sec = b.title ? SECTIONS[b.title.toLowerCase()] : undefined;
        const Icon = sec?.icon;
        const amber = sec?.tone === "amber";
        const items: ReactNode[] = [];
        let list: string[] = [];
        const flush = () => {
          if (list.length)
            items.push(
              <ul key={`l${items.length}`} className="ml-1 space-y-1">
                {list.map((t, k) => (
                  <li key={k} className="flex gap-2">
                    <span className={`mt-2 size-1.5 shrink-0 rounded-full ${amber ? "bg-amber-500" : "bg-teal-500"}`} aria-hidden />
                    <span className="min-w-0 break-words">{t}</span>
                  </li>
                ))}
              </ul>,
            );
          list = [];
        };
        for (const it of b.items) {
          if (it.li) list.push(it.text);
          else {
            flush();
            items.push(
              <p key={`p${items.length}`} className={`break-words ${b.title?.toLowerCase() === "headline" ? "text-base font-medium text-stone-900 dark:text-stone-50" : ""}`}>
                {it.text}
              </p>,
            );
          }
        }
        flush();
        return (
          <section key={i} className={amber ? "rounded-xl border border-amber-200 bg-amber-50/70 p-3 dark:border-amber-900/60 dark:bg-amber-950/30" : ""}>
            {b.title && (
              <h4 className={`mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide ${amber ? "text-amber-800 dark:text-amber-300" : "text-teal-700 dark:text-teal-300"}`}>
                {Icon && <Icon className="size-3.5" aria-hidden />}
                {b.title}
              </h4>
            )}
            <div className="space-y-1.5">{items}</div>
          </section>
        );
      })}
    </div>
  );
}

function Orb({ size, listening, speaking }: { size: "sm" | "lg"; listening: boolean; speaking: boolean }) {
  const dim = size === "lg" ? "size-24 text-2xl" : "size-10 text-xs";
  return (
    <div className={`${css.orb} ${dim} shrink-0 font-semibold tracking-wide ${listening ? css.listening : speaking ? css.speaking : ""}`} aria-hidden>
      <span className={css.ring} />
      <span className={css.ring} />
      <span className={css.ring} />
      {listening ? <Mic className={size === "lg" ? "size-9" : "size-4"} /> : speaking ? <span className={css.bars}><span /><span /><span /><span /></span> : "CMO"}
    </div>
  );
}

function Switch({ on, onChange, label, hint, icon: Icon }: { on: boolean; onChange: () => void; label: string; hint: string; icon: LucideIcon }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={onChange} className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-stone-50 dark:hover:bg-stone-800/60">
      <Icon className="size-4 shrink-0 text-stone-500 dark:text-stone-400" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-stone-800 dark:text-stone-100">{label}</span>
        <span className="block text-xs text-stone-500 dark:text-stone-400">{hint}</span>
      </span>
      <span className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${on ? "bg-teal-600" : "bg-stone-300 dark:bg-stone-700"}`}>
        <span className={`absolute top-0.5 size-4 rounded-full bg-white shadow transition-all ${on ? "left-[18px]" : "left-0.5"}`} />
      </span>
    </button>
  );
}

function Stat({ label, value, sub, href, warn }: { label: string; value: string; sub?: string; href?: string; warn?: boolean }) {
  const body = (
    <>
      <span className="block text-xs text-stone-500 dark:text-stone-400">{label}</span>
      <span className={`block text-xl font-semibold tabular-nums ${warn ? "text-amber-700 dark:text-amber-300" : "text-stone-900 dark:text-stone-50"}`}>{value}</span>
      {sub && <span className="block truncate text-xs text-stone-500 dark:text-stone-400">{sub}</span>}
    </>
  );
  const cls = "block rounded-xl border border-stone-200 p-3 dark:border-stone-800";
  return href ? (
    <Link href={href} className={`${cls} hover:border-teal-400 hover:bg-teal-50/40 dark:hover:border-teal-700 dark:hover:bg-teal-950/30`}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/* Browser speech recognition (Chrome, Edge, Safari). Typed loosely: it is not in the TypeScript DOM library. */
type RecResult = { isFinal: boolean; 0: { transcript: string } };
type Rec = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<RecResult> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
};
function recognitionCtor(): (new () => Rec) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: new () => Rec; webkitSpeechRecognition?: new () => Rec };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** Text as it should sound: no markdown symbols, links said as "link". */
export function speakable(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, "link")
    .replace(/[*_`]+/g, "")
    .replace(/[#>|]+/g, " ")
    .replace(/\s*\n\s*/g, ". ")
    .replace(/\.\s*\./g, ".")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Pieces of an answer for the voice, whole sentences each. The first is kept short so the voice starts soon; the next
 * piece is made while the one before it plays.
 */
export function speechChunks(text: string, max = 220, firstMax = max): string[] {
  const sentences = speakable(text).match(/[^.!?]+[.!?]*/g) ?? [];
  const out: string[] = [];
  let cur = "";
  for (const s of sentences.map((x) => x.trim()).filter(Boolean)) {
    if (cur && (cur + " " + s).length > (out.length ? max : firstMax)) {
      out.push(cur);
      cur = s;
    } else cur = cur ? `${cur} ${s}` : s;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * One piece read by the organisation's Kokoro voice (the News Shorts voice), made on the server: never the browser's
 * own voice. Returns an object URL for the WAV.
 */
async function fetchSpeech(text: string, signal: AbortSignal): Promise<string> {
  const res = await fetch("/api/talk/speech", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal });
  if (!res.ok) {
    const j = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new Error(j?.message ?? "The voice could not be reached.");
  }
  return URL.createObjectURL(await res.blob());
}

/**
 * A tenth of a second of silence (16-bit mono WAV) played from a tap or key press, so the browser lets the answer play
 * when it arrives later. A blob: URL, which the page's security policy allows for media.
 */
function silentClipUrl(): string {
  const rate = 8000;
  const samples = rate / 10;
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const str = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + samples * 2, true);
  str(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, samples * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

/* Client-only values, read without a hydration mismatch (the server renders the fallback). */
const noSubscribe = () => () => {};
const SPEAK_KEY = "aura.talk.speak";
const speakListeners = new Set<() => void>();
const subscribeSpeak = (cb: () => void) => {
  speakListeners.add(cb);
  return () => {
    speakListeners.delete(cb);
  };
};
const speakEnabled = () => window.localStorage.getItem(SPEAK_KEY) !== "off";
function setSpeakEnabled(on: boolean) {
  window.localStorage.setItem(SPEAK_KEY, on ? "on" : "off");
  speakListeners.forEach((l) => l());
}

const toMsg = (m: AssistantMessage): Msg => {
  const meta = m.meta as { mode?: string; note?: string | null; kind?: string };
  return { id: m.id, role: m.role, content: m.content, mode: meta.mode ?? null, note: meta.note ?? null, kind: meta.kind ?? null, at: new Date(m.createdAt).toISOString() };
};

function ago(iso: string | null): string {
  if (!iso) return "never";
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h} hour${h === 1 ? "" : "s"} ago`;
  return `${Math.round(h / 24)} days ago`;
}

export function TalkChat({
  agents,
  products,
  initial,
  lastBrief: lastBriefInitial,
  glance,
}: {
  agents: readonly string[];
  products: { id: number; name: string }[];
  initial: Msg[];
  lastBrief: string | null;
  glance: Glance;
}) {
  const [msgs, setMsgs] = useState<Msg[]>(initial);
  const [text, setText] = useState("");
  const [agent, setAgent] = useState("");
  const [productId, setProductId] = useState("");
  const [days, setDays] = useState("1");
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const [lastBrief, setLastBrief] = useState(lastBriefInitial);
  const voiceOk = useSyncExternalStore(noSubscribe, () => !!recognitionCtor(), () => false);
  const speakOn = useSyncExternalStore(subscribeSpeak, speakEnabled, () => true);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [voiceLoading, setVoiceLoading] = useState(false);
  const [handsFree, setHandsFree] = useState(false);
  const [showFocus, setShowFocus] = useState(false);
  // Times are formatted in the browser's locale and time zone, so they render only after hydration.
  const mounted = useSyncExternalStore(noSubscribe, () => true, () => false);
  const clock = (iso: string, opts: Intl.DateTimeFormatOptions) => (mounted ? new Date(iso).toLocaleString([], opts) : "");
  const end = useRef<HTMLDivElement>(null);
  const rec = useRef<Rec | null>(null);
  const handsFreeRef = useRef(false);
  const listenRef = useRef<() => void>(() => {});
  const audio = useRef<HTMLAudioElement | null>(null);
  const audioUnlocked = useRef(false);
  const speechRun = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      rec.current?.abort();
      speechRun.current?.abort();
      audio.current?.pause();
    };
  }, []);

  const player = useCallback(() => (audio.current ??= new Audio()), []);

  /** Call from a tap or key press: Safari and some phones only allow sound that a person started. */
  const unlockAudio = useCallback(() => {
    if (audioUnlocked.current) return;
    audioUnlocked.current = true;
    const a = player();
    const url = silentClipUrl();
    a.src = url;
    void a
      .play()
      .catch(() => {})
      .finally(() => setTimeout(() => URL.revokeObjectURL(url), 1000));
  }, [player]);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [msgs, pending]);

  const stopSpeaking = useCallback(() => {
    speechRun.current?.abort();
    speechRun.current = null;
    audio.current?.pause();
    setSpeaking(false);
    setVoiceLoading(false);
  }, []);

  /** Reads an answer with the Kokoro voice, piece by piece; the next piece is fetched while one plays. */
  const speak = useCallback(
    (content: string, force = false) => {
      if (!force && !speakEnabled()) {
        if (handsFreeRef.current) listenRef.current();
        return;
      }
      if (force) unlockAudio();
      speechRun.current?.abort();
      const chunks = speechChunks(content, 260, 140);
      if (!chunks.length) return;
      const run = new AbortController();
      speechRun.current = run;
      const a = player();
      a.pause();
      setSpeaking(true);
      setVoiceLoading(true);
      const urls: string[] = [];
      const fetched = new Map<number, Promise<string>>();
      const get = (i: number) => {
        let p = fetched.get(i);
        if (!p) {
          p = fetchSpeech(chunks[i]!, run.signal).then((u) => (urls.push(u), u));
          p.catch(() => {});
          fetched.set(i, p);
        }
        return p;
      };
      const playToEnd = () =>
        new Promise<void>((resolve, reject) => {
          if (run.signal.aborted) return resolve();
          const off = () => {
            a.removeEventListener("ended", done);
            a.removeEventListener("error", bad);
            run.signal.removeEventListener("abort", done);
          };
          const done = () => (off(), resolve());
          const bad = () => (off(), reject(new Error("The voice clip could not be played.")));
          a.addEventListener("ended", done);
          a.addEventListener("error", bad);
          run.signal.addEventListener("abort", done);
        });
      void (async () => {
        try {
          for (let i = 0; i < chunks.length; i++) {
            const url = await get(i);
            if (run.signal.aborted) return;
            if (i + 1 < chunks.length) void get(i + 1);
            setVoiceLoading(false);
            a.src = url;
            await a.play();
            await playToEnd();
            if (run.signal.aborted) return;
          }
          if (handsFreeRef.current) listenRef.current();
        } catch (e) {
          if (!run.signal.aborted) {
            const err = e as Error;
            setError(err.name === "NotAllowedError" ? "The browser blocked the sound. Press Listen under the answer to hear it." : err.message);
          }
        } finally {
          if (speechRun.current === run) {
            speechRun.current = null;
            setSpeaking(false);
            setVoiceLoading(false);
          }
          urls.forEach((u) => URL.revokeObjectURL(u));
        }
      })();
    },
    [player, unlockAudio],
  );

  const applyResult = useCallback(
    (r: Awaited<ReturnType<typeof askAgents>>) => {
      if (!r.ok) {
        setError(r.message);
        return;
      }
      setMsgs((m) => [...m.filter((x) => typeof x.id === "number"), toMsg(r.user), toMsg(r.assistant)]);
      speak(r.assistant.content);
    },
    [speak],
  );

  const send = useCallback(
    (question: string) => {
      const q = question.trim();
      if (!q || pending) return;
      setError("");
      setText("");
      stopSpeaking();
      unlockAudio();
      setMsgs((m) => [...m, { id: `tmp-${Date.now()}`, role: "user", content: q, mode: null, note: null, kind: null, at: new Date().toISOString() }]);
      start(async () => {
        applyResult(await askAgents({ question: q, agent: agent || null, productId: productId ? Number(productId) : null, days: Number(days) }));
      });
    },
    [pending, agent, productId, days, applyResult, stopSpeaking, unlockAudio],
  );

  function brief() {
    if (pending) return;
    setError("");
    stopSpeaking();
    unlockAudio();
    start(async () => {
      const r = await briefMe();
      applyResult(r);
      if (r.ok) setLastBrief(new Date(r.assistant.createdAt).toISOString());
    });
  }

  const listen = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor || listening) return;
    stopSpeaking();
    unlockAudio();
    setError("");
    const r = new Ctor();
    r.lang = document.documentElement.lang || navigator.language || "en-US";
    r.interimResults = true;
    r.continuous = false;
    let finalText = "";
    r.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i]!;
        if (res.isFinal) finalText += res[0].transcript;
        else interim += res[0].transcript;
      }
      setText((finalText + interim).trimStart());
    };
    r.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") setError("The microphone is blocked. Allow it for this site in the browser's address bar, then try again.");
      else if (e.error === "network") setError("Voice input needs the browser's online speech service and it could not be reached. Type instead.");
      else if (e.error !== "no-speech" && e.error !== "aborted") setError(`Voice input stopped (${e.error}).`);
    };
    r.onend = () => {
      setListening(false);
      rec.current = null;
      if (finalText.trim()) send(finalText);
    };
    rec.current = r;
    setListening(true);
    try {
      r.start();
    } catch {
      setListening(false);
    }
  }, [listening, send, stopSpeaking, unlockAudio]);

  useEffect(() => {
    listenRef.current = listen;
  }, [listen]);

  const busy = pending || listening;
  const status = listening ? "Listening..." : voiceLoading ? "Getting the voice ready..." : speaking ? "Speaking" : pending ? "Thinking..." : "Online";
  const toggleMic = () => (listening ? rec.current?.stop() : listen());

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
      {/* Conversation */}
      <section className={`${card} flex h-[calc(100vh-11rem)] min-h-[34rem] flex-col overflow-hidden`} aria-label="Conversation with the CMO">
        <header className="flex items-center gap-3 border-b border-stone-200 px-4 py-3 dark:border-stone-800">
          <Orb size="sm" listening={listening} speaking={speaking} />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-semibold text-stone-900 dark:text-stone-50">AI Chief Marketing Officer</h2>
            <p className="flex items-center gap-1.5 text-xs text-stone-500 dark:text-stone-400">
              <span className={`size-1.5 rounded-full ${listening ? "bg-red-500" : speaking || pending ? "bg-teal-500 motion-safe:animate-pulse" : "bg-emerald-500"}`} aria-hidden />
              {status}
              {(agent || productId || days !== "1") && <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-medium uppercase dark:bg-stone-800">focus on</span>}
            </p>
          </div>
          {speaking && (
            <button type="button" onClick={stopSpeaking} className="inline-flex items-center gap-1.5 rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-50 dark:border-stone-700 dark:text-stone-200 dark:hover:bg-stone-800">
              <Square className="size-3" aria-hidden /> Stop
            </button>
          )}
          <button type="button" className={`${iconBtn} ${showFocus ? iconOn : ""}`} aria-expanded={showFocus} title="Focus the answers on an agent, product or period" onClick={() => setShowFocus(!showFocus)}>
            <SlidersHorizontal className="size-4" aria-hidden />
            <span className="sr-only">Focus</span>
          </button>
          <button
            type="button"
            className={iconBtn}
            title="Clear conversation"
            disabled={busy || msgs.length === 0}
            onClick={() => {
              if (!window.confirm("Clear your conversation history? This cannot be undone.")) return;
              stopSpeaking();
              start(async () => {
                await clearAssistantHistory();
                setMsgs([]);
                setLastBrief(null);
              });
            }}
          >
            <Trash2 className="size-4" aria-hidden />
            <span className="sr-only">Clear conversation</span>
          </button>
        </header>

        {showFocus && (
          <div className="grid gap-3 border-b border-stone-200 bg-stone-50 px-4 py-3 sm:grid-cols-3 dark:border-stone-800 dark:bg-stone-950/40">
            <label className="text-xs">
              <span className="mb-1 block font-medium text-stone-600 dark:text-stone-400">Agent</span>
              <select className={field} value={agent} onChange={(e) => setAgent(e.target.value)}>
                <option value="">All agents</option>
                {agents.map((a) => (
                  <option key={a} value={a}>
                    {a.replace("_", " ")}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs">
              <span className="mb-1 block font-medium text-stone-600 dark:text-stone-400">Product</span>
              <select className={field} value={productId} onChange={(e) => setProductId(e.target.value)}>
                <option value="">All products</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs">
              <span className="mb-1 block font-medium text-stone-600 dark:text-stone-400">Period for questions</span>
              <select className={field} value={days} onChange={(e) => setDays(e.target.value)}>
                <option value="1">Last 24 hours</option>
                <option value="7">Last 7 days</option>
                <option value="30">Last 30 days</option>
              </select>
            </label>
          </div>
        )}

        <div className="flex-1 overflow-y-auto bg-stone-50/60 px-4 py-5 dark:bg-stone-950/30" role="log" aria-live="polite" aria-label="Messages">
          {msgs.length === 0 && !pending ? (
            <div className="mx-auto flex h-full max-w-lg flex-col items-center justify-center text-center">
              <Orb size="lg" listening={listening} speaking={speaking} />
              <h3 className="mt-6 text-xl font-semibold text-stone-900 dark:text-stone-50">Hi, I run your marketing department.</h3>
              <p className="mt-2 text-sm text-stone-600 dark:text-stone-400">
                Ask me what the team did, what is working, or what needs you. Or let me brief you on everything since we last spoke.
              </p>
              <div className="mt-6 flex flex-wrap justify-center gap-2">
                <button type="button" onClick={brief} disabled={busy} className="inline-flex items-center gap-2 rounded-xl bg-teal-700 px-5 py-2.5 text-sm font-medium text-white shadow-sm hover:bg-teal-800 disabled:opacity-50">
                  <Sparkles className="size-4" aria-hidden /> Brief me
                </button>
                {voiceOk && (
                  <button type="button" onClick={toggleMic} disabled={pending} className="inline-flex items-center gap-2 rounded-xl border border-stone-300 bg-white px-5 py-2.5 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100 dark:hover:bg-stone-800">
                    <Mic className="size-4" aria-hidden /> Talk to me
                  </button>
                )}
              </div>
              <div className="mt-8 grid w-full gap-2 sm:grid-cols-2">
                {QUICK.slice(0, 4).map((q) => (
                  <button
                    key={q.label}
                    type="button"
                    disabled={busy}
                    onClick={() => send(q.prompt)}
                    className="rounded-xl border border-stone-200 bg-white px-3.5 py-2.5 text-left text-sm text-stone-700 hover:border-teal-400 hover:text-teal-800 disabled:opacity-50 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-300 dark:hover:border-teal-700 dark:hover:text-teal-200"
                  >
                    {q.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <ol className="mx-auto max-w-5xl space-y-5">
              {msgs.map((m) =>
                m.role === "user" ? (
                  <li key={m.id} className="flex justify-end">
                    <div className="max-w-[80%] rounded-2xl rounded-br-md bg-teal-700 px-4 py-2.5 text-sm text-white shadow-sm">
                      <p className="whitespace-pre-wrap break-words">{m.content}</p>
                      <p className="mt-1 text-right text-[11px] text-teal-100/80">{clock(m.at, { hour: "2-digit", minute: "2-digit" })}</p>
                    </div>
                  </li>
                ) : (
                  <li key={m.id} className="flex gap-3">
                    <Orb size="sm" listening={false} speaking={false} />
                    <div
                      className={`min-w-0 flex-1 rounded-2xl rounded-tl-md border px-4 py-3 text-sm leading-relaxed text-stone-800 shadow-sm dark:text-stone-200 ${
                        m.kind === "brief" ? "border-teal-200 bg-white dark:border-teal-900/70 dark:bg-stone-900" : "border-stone-200 bg-white dark:border-stone-800 dark:bg-stone-900"
                      }`}
                    >
                      {m.kind === "brief" && (
                        <p className="mb-3 inline-flex items-center gap-1.5 rounded-full bg-teal-50 px-2.5 py-0.5 text-xs font-semibold text-teal-800 dark:bg-teal-950 dark:text-teal-200">
                          <Sparkles className="size-3" aria-hidden /> Brief
                        </p>
                      )}
                      <Rich text={m.content} />
                      {m.mode === "template" && (
                        <p className="mt-3 border-t border-stone-200 pt-2 text-xs text-stone-500 dark:border-stone-700 dark:text-stone-400">{m.note ?? "Automatic summary built from your data."}</p>
                      )}
                      <div className="mt-2 flex items-center gap-3 text-[11px] text-stone-500 dark:text-stone-400">
                        <span>{clock(m.at, { dateStyle: "medium", timeStyle: "short" })}</span>
                        <button type="button" className="inline-flex items-center gap-1 hover:text-teal-700 dark:hover:text-teal-300" onClick={() => speak(m.content, true)}>
                          <Play className="size-3" aria-hidden /> Listen
                        </button>
                      </div>
                    </div>
                  </li>
                ),
              )}
              {pending && (
                <li className="flex items-center gap-3">
                  <Orb size="sm" listening={false} speaking={false} />
                  <div className="rounded-2xl rounded-tl-md border border-stone-200 bg-white px-4 py-3 text-teal-600 shadow-sm dark:border-stone-800 dark:bg-stone-900 dark:text-teal-400">
                    <span className={css.dots} aria-label="Thinking">
                      <span />
                      <span />
                      <span />
                    </span>
                  </div>
                </li>
              )}
            </ol>
          )}
          <div ref={end} />
        </div>

        <div className="border-t border-stone-200 bg-white p-3 dark:border-stone-800 dark:bg-stone-900">
          {error && (
            <p role="alert" className="mb-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
              {error}
            </p>
          )}
          {msgs.length > 0 && (
            <div className="mb-2 flex gap-2 overflow-x-auto pb-1" aria-label="Quick questions">
              {QUICK.map((q) => (
                <button
                  key={q.label}
                  type="button"
                  disabled={busy}
                  onClick={() => send(q.prompt)}
                  className="shrink-0 rounded-full border border-stone-200 px-3 py-1 text-xs text-stone-600 hover:border-teal-400 hover:text-teal-800 disabled:opacity-50 dark:border-stone-700 dark:text-stone-300 dark:hover:border-teal-700 dark:hover:text-teal-200"
                >
                  {q.label}
                </button>
              ))}
            </div>
          )}
          <form
            className={`flex items-center gap-2 rounded-2xl border bg-stone-50 p-1.5 pl-2 transition-colors focus-within:border-teal-500 dark:bg-stone-950/50 ${listening ? "border-red-400 dark:border-red-700" : "border-stone-300 dark:border-stone-700"}`}
            onSubmit={(e) => {
              e.preventDefault();
              send(text);
            }}
          >
            {voiceOk && (
              <button
                type="button"
                onClick={toggleMic}
                disabled={pending}
                aria-label={listening ? "Stop listening" : "Speak your question"}
                aria-pressed={listening}
                className={`relative inline-flex size-10 shrink-0 items-center justify-center rounded-xl disabled:opacity-50 ${listening ? "bg-red-600 text-white" : "text-stone-600 hover:bg-stone-200 dark:text-stone-300 dark:hover:bg-stone-800"}`}
              >
                {listening && <span className="absolute inset-0 rounded-xl bg-red-500 motion-safe:animate-ping opacity-30" aria-hidden />}
                {listening ? <MicOff className="relative size-5" aria-hidden /> : <Mic className="size-5" aria-hidden />}
              </button>
            )}
            <label className="sr-only" htmlFor="talk-q">
              Your question
            </label>
            <input
              id="talk-q"
              className="min-w-0 flex-1 bg-transparent px-1 py-2 text-sm text-stone-900 outline-none placeholder:text-stone-400 dark:text-stone-100"
              value={text}
              maxLength={1000}
              onChange={(e) => setText(e.target.value)}
              placeholder={listening ? "Listening, speak now..." : voiceOk ? "Ask the CMO, or press the microphone and speak" : "Ask the CMO anything"}
              autoComplete="off"
            />
            <button
              type="submit"
              disabled={busy || !text.trim()}
              aria-label="Send"
              className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-teal-700 text-white hover:bg-teal-800 disabled:bg-stone-300 disabled:text-stone-500 dark:disabled:bg-stone-800"
            >
              <ArrowUp className="size-5" aria-hidden />
            </button>
          </form>
        </div>
      </section>

      {/* Side panel */}
      <aside className="space-y-4">
        <section className={`${card} overflow-hidden`}>
          <div className="bg-gradient-to-br from-teal-700 to-teal-900 p-5 text-white">
            <p className="text-xs font-semibold uppercase tracking-wider text-teal-100/80">Daily brief</p>
            <p className="mt-1 text-lg font-semibold leading-snug">Everything the team did since your last brief</p>
            <p className="mt-1 text-xs text-teal-100/80" suppressHydrationWarning>
              Last brief: {mounted ? ago(lastBrief) : ""}
            </p>
            <button type="button" onClick={brief} disabled={busy} className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-teal-800 shadow-sm hover:bg-teal-50 disabled:opacity-60">
              <Sparkles className="size-4" aria-hidden /> {pending ? "Preparing..." : "Brief me"}
            </button>
          </div>
        </section>

        <section className={`${card} p-4`} aria-labelledby="glance-h">
          <h2 id="glance-h" className="mb-3 text-sm font-semibold text-stone-900 dark:text-stone-50">
            At a glance
          </h2>
          <div className="grid grid-cols-2 gap-2">
            <Stat
              label="Followers"
              value={glance.followers === null ? "-" : String(glance.followers)}
              sub={glance.followers === null ? "not measured yet" : glance.followers7d === null ? "weekly change soon" : `${glance.followers7d >= 0 ? "+" : ""}${glance.followers7d} this week`}
              href="/audience"
            />
            <Stat label="Published" value={String(glance.published24h)} sub="last 24 hours" href="/content" />
            <Stat
              label="Scheduled"
              value={String(glance.scheduled)}
              sub={glance.nextPostAt ? `next ${clock(glance.nextPostAt, { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : "nothing queued"}
              href="/calendar"
            />
            <Stat label="Needs you" value={String(glance.waiting)} sub={glance.waiting ? "waiting for approval" : "nothing waiting"} href="/approvals" warn={glance.waiting > 0} />
          </div>
          {!glance.workerAlive && (
            <p className="mt-3 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden /> The background worker is not running, so agents are not working right now.
            </p>
          )}
        </section>

        <section className={`${card} p-2`} aria-label="Voice settings">
          <Switch
            on={speakOn}
            icon={speakOn ? Volume2 : VolumeX}
            label="Read replies aloud"
            hint="In your Kokoro voice, the one your videos use"
            onChange={() => {
              setSpeakEnabled(!speakOn);
              if (speakOn) stopSpeaking();
              else unlockAudio();
            }}
          />
          {voiceOk && (
            <Switch
              on={handsFree}
              icon={Headphones}
              label="Hands-free"
              hint="Listen again after each reply"
              onChange={() => {
                setHandsFree(!handsFree);
                handsFreeRef.current = !handsFree;
              }}
            />
          )}
          <p className="px-2 pb-1 pt-2 text-[11px] leading-relaxed text-stone-500 dark:text-stone-400">
            {voiceOk
              ? "Your browser turns speech into text (Chrome and Edge use their online speech service). "
              : "Voice input works in Chrome, Edge and Safari; in this browser, type instead. "}
            Answers are read by Kokoro, the open-source voice your News Shorts use (Settings › News Shorts), on your own server. The CMO only reports from your data and never changes anything.
          </p>
        </section>
      </aside>
    </div>
  );
}
