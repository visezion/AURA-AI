"use client";

import { Headphones, Loader2, Mic, MicOff, Send, SlidersHorizontal, Sparkles, Square, Trash2, Volume2, VolumeX } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import type { AssistantMessage } from "@/db/schema";
import { askAgents, briefMe, clearAssistantHistory } from "./actions";

export type Msg = { id: number | string; role: "user" | "assistant"; content: string; mode: string | null; note: string | null; kind: string | null; at: string };

const QUICK: { label: string; prompt: string }[] = [
  { label: "What's waiting or blocked?", prompt: "What is waiting for me or blocked right now, and why?" },
  { label: "What did we publish?", prompt: "What did we publish in this period? Also list posts that failed and why." },
  { label: "How are our followers?", prompt: "How are our social accounts growing? Followers per account and what is working." },
  { label: "Outreach status", prompt: "What is the outreach status? Include the readiness gate and any blockers." },
  { label: "Spending", prompt: "How much AI have we spent versus the budget, and were any AI calls blocked?" },
];

const field =
  "rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-900 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100";
const chip =
  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm disabled:opacity-50 border-stone-300 bg-white text-stone-700 hover:bg-stone-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200 dark:hover:bg-stone-800";
const chipOn = "border-teal-600 bg-teal-50 text-teal-800 dark:border-teal-500 dark:bg-teal-950 dark:text-teal-200";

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

/** Short chunks: some browsers stop reading long utterances part-way. */
export function speechChunks(text: string, max = 220): string[] {
  const sentences = speakable(text).match(/[^.!?]+[.!?]*/g) ?? [];
  const out: string[] = [];
  let cur = "";
  for (const s of sentences.map((x) => x.trim()).filter(Boolean)) {
    if (cur && (cur + " " + s).length > max) {
      out.push(cur);
      cur = s;
    } else cur = cur ? `${cur} ${s}` : s;
  }
  if (cur) out.push(cur);
  return out;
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
}: {
  agents: readonly string[];
  products: { id: number; name: string }[];
  initial: Msg[];
  lastBrief: string | null;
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
  const ttsOk = useSyncExternalStore(noSubscribe, () => "speechSynthesis" in window, () => false);
  const speakOn = useSyncExternalStore(subscribeSpeak, speakEnabled, () => true);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [handsFree, setHandsFree] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const rec = useRef<Rec | null>(null);
  const handsFreeRef = useRef(false);
  const listenRef = useRef<() => void>(() => {});

  useEffect(() => {
    return () => {
      rec.current?.abort();
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    };
  }, []);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [msgs, pending]);

  const stopSpeaking = useCallback(() => {
    if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
    setSpeaking(false);
  }, []);

  const speak = useCallback((content: string, force = false) => {
    if (typeof window === "undefined" || !("speechSynthesis" in window) || (!force && !speakEnabled())) {
      if (handsFreeRef.current) listenRef.current();
      return;
    }
    const synth = window.speechSynthesis;
    synth.cancel();
    const chunks = speechChunks(content);
    if (!chunks.length) return;
    setSpeaking(true);
    chunks.forEach((c, i) => {
      const u = new SpeechSynthesisUtterance(c);
      u.lang = document.documentElement.lang || navigator.language || "en-US";
      u.rate = 1.02;
      if (i === chunks.length - 1) {
        u.onend = () => {
          setSpeaking(false);
          if (handsFreeRef.current) listenRef.current();
        };
        u.onerror = () => setSpeaking(false);
      }
      synth.speak(u);
    });
  }, []);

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
      setMsgs((m) => [...m, { id: `tmp-${Date.now()}`, role: "user", content: q, mode: null, note: null, kind: null, at: new Date().toISOString() }]);
      start(async () => {
        applyResult(await askAgents({ question: q, agent: agent || null, productId: productId ? Number(productId) : null, days: Number(days) }));
      });
    },
    [pending, agent, productId, days, applyResult, stopSpeaking],
  );

  function brief() {
    if (pending) return;
    setError("");
    stopSpeaking();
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
  }, [listening, send, stopSpeaking]);

  useEffect(() => {
    listenRef.current = listen;
  }, [listen]);

  const busy = pending || listening;

  return (
    <div className="space-y-4">
      <section className="rounded-2xl border border-stone-200 bg-gradient-to-br from-teal-50 to-white p-5 dark:border-stone-800 dark:from-teal-950/40 dark:to-stone-900">
        <div className="flex flex-wrap items-center gap-4">
          <div
            className={`grid size-14 shrink-0 place-items-center rounded-full bg-teal-700 text-lg font-semibold text-white ${speaking ? "ring-4 ring-teal-300 dark:ring-teal-700 motion-safe:animate-pulse" : ""}`}
            aria-hidden
          >
            CMO
          </div>
          <div className="min-w-0 flex-1">
            <p className="font-semibold text-stone-900 dark:text-stone-50">Your AI Chief Marketing Officer</p>
            <p className="text-sm text-stone-600 dark:text-stone-400">
              {speaking ? "Talking..." : listening ? "Listening..." : pending ? "Gathering the latest data..." : `Last brief: ${ago(lastBrief)}`}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={brief}
              disabled={busy}
              className="inline-flex items-center gap-2 rounded-lg bg-teal-700 px-4 py-2.5 text-sm font-medium text-white hover:bg-teal-800 disabled:opacity-50"
            >
              <Sparkles className="size-4" aria-hidden /> Brief me
            </button>
            {voiceOk && (
              <button
                type="button"
                onClick={() => (listening ? rec.current?.stop() : listen())}
                disabled={pending}
                aria-pressed={listening}
                className={`inline-flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium disabled:opacity-50 ${
                  listening ? "bg-red-600 text-white hover:bg-red-700" : "border border-teal-700 text-teal-800 hover:bg-teal-50 dark:border-teal-500 dark:text-teal-200 dark:hover:bg-teal-950"
                }`}
              >
                {listening ? <MicOff className="size-4" aria-hidden /> : <Mic className="size-4" aria-hidden />}
                {listening ? "Stop listening" : "Talk"}
              </button>
            )}
            {speaking && (
              <button type="button" onClick={stopSpeaking} className="inline-flex items-center gap-2 rounded-lg border border-stone-300 px-3 py-2.5 text-sm text-stone-700 hover:bg-stone-50 dark:border-stone-700 dark:text-stone-200 dark:hover:bg-stone-800">
                <Square className="size-4" aria-hidden /> Stop talking
              </button>
            )}
          </div>
        </div>
        <p className="mt-3 text-xs text-stone-500 dark:text-stone-400">
          {voiceOk
            ? "Your browser turns your voice into text (Chrome and Edge use their online speech service). The CMO reports from your own data and never changes anything."
            : "Voice input is not available in this browser (it works in Chrome, Edge and Safari), so type instead. The CMO reports from your own data and never changes anything."}
        </p>
      </section>

      <div className="flex flex-wrap items-center gap-2">
        {ttsOk && (
          <button
            type="button"
            className={`${chip} ${speakOn ? chipOn : ""}`}
            aria-pressed={speakOn}
            onClick={() => {
              setSpeakEnabled(!speakOn);
              if (speakOn) stopSpeaking();
            }}
          >
            {speakOn ? <Volume2 className="size-4" aria-hidden /> : <VolumeX className="size-4" aria-hidden />} Read replies aloud
          </button>
        )}
        {voiceOk && (
          <button
            type="button"
            className={`${chip} ${handsFree ? chipOn : ""}`}
            aria-pressed={handsFree}
            title="After each reply, listen again automatically"
            onClick={() => {
              setHandsFree(!handsFree);
              handsFreeRef.current = !handsFree;
            }}
          >
            <Headphones className="size-4" aria-hidden /> Hands-free
          </button>
        )}
        <details className="group">
          <summary className={`${chip} cursor-pointer list-none`}>
            <SlidersHorizontal className="size-4" aria-hidden /> Focus{agent || productId || days !== "1" ? " (on)" : ""}
          </summary>
          <div className="mt-2 flex flex-wrap items-end gap-3 rounded-xl border border-stone-200 bg-white p-3 dark:border-stone-800 dark:bg-stone-900">
            <label className="text-sm">
              <span className="mb-1 block text-stone-600 dark:text-stone-400">Agent</span>
              <select className={field} value={agent} onChange={(e) => setAgent(e.target.value)}>
                <option value="">All agents</option>
                {agents.map((a) => (
                  <option key={a} value={a}>
                    {a.replace("_", " ")}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-stone-600 dark:text-stone-400">Product</span>
              <select className={field} value={productId} onChange={(e) => setProductId(e.target.value)}>
                <option value="">All products</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-stone-600 dark:text-stone-400">Period for questions</span>
              <select className={field} value={days} onChange={(e) => setDays(e.target.value)}>
                <option value="1">Last 24 hours</option>
                <option value="7">Last 7 days</option>
                <option value="30">Last 30 days</option>
              </select>
            </label>
          </div>
        </details>
        <button
          type="button"
          className="ml-auto inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-950"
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
          <Trash2 className="size-4" aria-hidden /> Clear
        </button>
      </div>

      <div
        className="h-[30rem] space-y-3 overflow-y-auto rounded-xl border border-stone-200 bg-white p-4 dark:border-stone-800 dark:bg-stone-900"
        role="log"
        aria-live="polite"
        aria-label="Conversation"
      >
        {msgs.length === 0 && !pending && (
          <div className="py-12 text-center text-sm text-stone-500 dark:text-stone-400">
            <p>Press &ldquo;Brief me&rdquo; for a rundown of everything that happened, or ask anything, such as &ldquo;What did we do today?&rdquo;</p>
            <div className="mt-4 flex flex-wrap justify-center gap-2" aria-label="Suggested questions">
              {QUICK.map((q) => (
                <button key={q.label} type="button" disabled={busy} onClick={() => send(q.prompt)} className={chip}>
                  {q.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {msgs.map((m) => (
          <div key={m.id} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
            <div
              className={`max-w-[85%] rounded-xl px-3.5 py-2.5 text-sm ${
                m.role === "user" ? "bg-teal-700 text-white" : "bg-stone-100 text-stone-900 dark:bg-stone-800 dark:text-stone-100"
              }`}
            >
              {m.kind === "brief" && <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-teal-700 dark:text-teal-300">Brief</p>}
              <p className="whitespace-pre-wrap break-words">{m.content}</p>
              {m.role === "assistant" && m.mode === "template" && (
                <p className="mt-2 border-t border-stone-300 pt-1.5 text-xs text-stone-500 dark:border-stone-600 dark:text-stone-400">{m.note ?? "Automatic summary built from your data."}</p>
              )}
              <div className={`mt-1 flex items-center gap-2 text-xs ${m.role === "user" ? "text-teal-100" : "text-stone-500 dark:text-stone-400"}`}>
                <span>{new Date(m.at).toLocaleString()}</span>
                {m.role === "assistant" && ttsOk && (
                  <button type="button" className="underline-offset-2 hover:underline" onClick={() => speak(m.content, true)}>
                    Play
                  </button>
                )}
              </div>
            </div>
          </div>
        ))}
        {pending && (
          <p className="flex items-center gap-2 text-sm text-stone-500 dark:text-stone-400">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Gathering the latest data...
          </p>
        )}
        <div ref={end} />
      </div>

      {msgs.length > 0 && (
        <div className="flex flex-wrap gap-2" aria-label="Quick questions">
          {QUICK.map((q) => (
            <button key={q.label} type="button" disabled={busy} onClick={() => send(q.prompt)} className={chip}>
              {q.label}
            </button>
          ))}
        </div>
      )}

      {error && (
        <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
          {error}
        </p>
      )}

      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          send(text);
        }}
      >
        {voiceOk && (
          <button
            type="button"
            onClick={() => (listening ? rec.current?.stop() : listen())}
            disabled={pending}
            aria-label={listening ? "Stop listening" : "Speak your question"}
            aria-pressed={listening}
            className={`inline-flex items-center rounded-lg px-3 py-2 disabled:opacity-50 ${listening ? "bg-red-600 text-white" : "border border-stone-300 text-stone-700 hover:bg-stone-50 dark:border-stone-700 dark:text-stone-200 dark:hover:bg-stone-800"}`}
          >
            {listening ? <MicOff className="size-4" aria-hidden /> : <Mic className="size-4" aria-hidden />}
          </button>
        )}
        <label className="sr-only" htmlFor="talk-q">
          Your question
        </label>
        <input
          id="talk-q"
          className={`${field} flex-1`}
          value={text}
          maxLength={1000}
          onChange={(e) => setText(e.target.value)}
          placeholder={listening ? "Listening..." : "Type or press the microphone and speak..."}
          autoComplete="off"
        />
        <button
          type="submit"
          disabled={busy || !text.trim()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-teal-700 px-4 py-2 text-sm font-medium text-white hover:bg-teal-800 disabled:opacity-50"
        >
          <Send className="size-4" aria-hidden /> Send
        </button>
      </form>
    </div>
  );
}
