import { ArrowUp, Mic, Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useShellActions } from "../../routes/shellActions";
import { matchIntent, SUGGESTIONS, type Intent } from "./intents";

type Recognition = {
  lang: string; interimResults: boolean; continuous: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null; onerror: (() => void) | null;
  start: () => void; stop: () => void;
};
type RecognitionCtor = new () => Recognition;

function speechCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** The intent launcher: matches what you type against a small table, then navigates, opens the stop dialog or the palette. */
export function CommandBar({ onStop }: { onStop: () => void }) {
  const navigate = useNavigate();
  const { openPalette } = useShellActions();
  const [text, setText] = useState("");
  const [listening, setListening] = useState(false);
  const [hint, setHint] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const recognition = useRef<Recognition | null>(null);
  const [canListen] = useState(() => speechCtor() !== null);

  // "/" focuses the bar from anywhere on the page, unless the user is already typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      e.preventDefault();
      input.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => () => recognition.current?.stop(), []);

  const run = useCallback((intent: Intent) => {
    if (intent.kind === "navigate") navigate(intent.to);
    else if (intent.kind === "stop") onStop();
    else openPalette(intent.query);
  }, [navigate, onStop, openPalette]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const intent = matchIntent(text);
    if (!intent) { setHint("Type what you want AURA to do."); input.current?.focus(); return; }
    setHint("");
    run(intent);
    setText("");
  };

  const listen = () => {
    const Ctor = speechCtor();
    if (!Ctor) return;
    if (listening) { recognition.current?.stop(); return; }
    const r = new Ctor();
    r.lang = document.documentElement.lang || "en-US";
    r.interimResults = false;
    r.continuous = false;
    r.onresult = (ev) => {
      const heard = Array.from(ev.results).map((alt) => alt[0]?.transcript ?? "").join(" ").trim();
      if (heard) setText(heard);
    };
    r.onend = () => { setListening(false); input.current?.focus(); };
    r.onerror = () => { setListening(false); setHint("The microphone is not available."); };
    recognition.current = r;
    setHint("");
    setListening(true);
    try { r.start(); } catch { setListening(false); }
  };

  return (
    <div className="cmd">
      <form className={`cmd-bar${listening ? " is-listening" : ""}`} onSubmit={submit} role="search" aria-label="Tell AURA what to do">
        <Sparkles size={18} className="cmd-spark" aria-hidden="true" />
        <input
          ref={input}
          type="text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Tell AURA what to do…"
          aria-label="Tell AURA what to do"
          aria-keyshortcuts="/"
          autoComplete="off"
          enterKeyHint="go"
        />
        {canListen && (
          <button type="button" className={`cmd-mic${listening ? " on" : ""}`} onClick={listen} aria-label={listening ? "Stop listening" : "Speak your request"} aria-pressed={listening}>
            <Mic size={18} aria-hidden="true" />
          </button>
        )}
        <span className="cmd-div" aria-hidden="true" />
        <button type="submit" className="cmd-send" aria-label="Send">
          <ArrowUp size={18} aria-hidden="true" />
        </button>
      </form>
      <div className="cmd-chips" role="group" aria-label="Suggestions">
        {SUGGESTIONS.map((s) => (
          <button key={s} type="button" className="cmd-chip" tabIndex={0} onMouseDown={(e) => e.preventDefault()} onClick={() => { setText(s); input.current?.focus(); }}>{s}</button>
        ))}
      </div>
      <p className="cmd-hint" role="status">{hint}</p>
    </div>
  );
}
