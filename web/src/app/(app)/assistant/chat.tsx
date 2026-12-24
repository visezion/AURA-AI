"use client";

import { Loader2, Send, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, useTransition } from "react";
import { askAgents, clearAssistantHistory } from "./actions";

type Msg = { id: number | string; role: "user" | "assistant"; content: string; mode: string | null; note: string | null; at: string };

const QUICK: { label: string; prompt: string }[] = [
  { label: "Daily update", prompt: "Give me a daily update: what did the agents do, what was published, and what needs my attention?" },
  { label: "What's waiting or blocked?", prompt: "What is waiting for me or blocked right now, and why?" },
  { label: "What did you publish?", prompt: "What did you publish in this period? Also list posts that failed and why." },
  { label: "Outreach status", prompt: "What is the outreach status? Include the readiness gate and any blockers." },
  { label: "Spending", prompt: "How much AI have we spent versus the budget, and were any AI calls blocked?" },
];

const field =
  "rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-900 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100";

export function AssistantChat({ agents, products, initial }: { agents: readonly string[]; products: { id: number; name: string }[]; initial: Msg[] }) {
  const [msgs, setMsgs] = useState<Msg[]>(initial);
  const [text, setText] = useState("");
  const [agent, setAgent] = useState("");
  const [productId, setProductId] = useState("");
  const [days, setDays] = useState("1");
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [msgs, pending]);

  function send(question: string) {
    const q = question.trim();
    if (!q || pending) return;
    setError("");
    setText("");
    setMsgs((m) => [...m, { id: `tmp-${Date.now()}`, role: "user", content: q, mode: null, note: null, at: new Date().toISOString() }]);
    start(async () => {
      const r = await askAgents({
        question: q,
        agent: agent || null,
        productId: productId ? Number(productId) : null,
        days: Number(days),
      });
      if (!r.ok) {
        setError(r.message);
        return;
      }
      const meta = r.assistant.meta as { mode?: string; note?: string | null };
      setMsgs((m) => [
        ...m.filter((x) => typeof x.id === "number" || !String(x.id).startsWith("tmp-")),
        { id: r.user.id, role: "user", content: r.user.content, mode: null, note: null, at: new Date(r.user.createdAt).toISOString() },
        { id: r.assistant.id, role: "assistant", content: r.assistant.content, mode: meta.mode ?? null, note: meta.note ?? null, at: new Date(r.assistant.createdAt).toISOString() },
      ]);
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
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
          <span className="mb-1 block text-stone-600 dark:text-stone-400">Period</span>
          <select className={field} value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="1">Last 24 hours</option>
            <option value="7">Last 7 days</option>
            <option value="30">Last 30 days</option>
          </select>
        </label>
        <button
          type="button"
          className="ml-auto inline-flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-950"
          disabled={pending || msgs.length === 0}
          onClick={() => {
            if (!window.confirm("Clear your chat history? This cannot be undone.")) return;
            start(async () => {
              await clearAssistantHistory();
              setMsgs([]);
            });
          }}
        >
          <Trash2 className="size-4" aria-hidden /> Clear
        </button>
      </div>

      <div className="flex flex-wrap gap-2" aria-label="Quick prompts">
        {QUICK.map((q) => (
          <button
            key={q.label}
            type="button"
            disabled={pending}
            onClick={() => send(q.prompt)}
            className="rounded-full border border-stone-300 bg-white px-3 py-1 text-sm text-stone-700 hover:bg-stone-50 disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200 dark:hover:bg-stone-800"
          >
            {q.label}
          </button>
        ))}
      </div>

      <div
        className="h-[28rem] space-y-3 overflow-y-auto rounded-xl border border-stone-200 bg-white p-4 dark:border-stone-800 dark:bg-stone-900"
        role="log"
        aria-live="polite"
        aria-label="Conversation"
      >
        {msgs.length === 0 && !pending && (
          <p className="py-16 text-center text-sm text-stone-500 dark:text-stone-400">
            Ask anything, such as &ldquo;What did you do today?&rdquo; or &ldquo;Why was this post not published?&rdquo;. Pick a quick prompt to start.
          </p>
        )}
        {msgs.map((m) => (
          <div key={m.id} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
            <div
              className={`max-w-[85%] rounded-xl px-3.5 py-2.5 text-sm ${
                m.role === "user" ? "bg-teal-700 text-white" : "bg-stone-100 text-stone-900 dark:bg-stone-800 dark:text-stone-100"
              }`}
            >
              <p className="whitespace-pre-wrap break-words">{m.content}</p>
              {m.role === "assistant" && m.mode === "template" && (
                <p className="mt-2 border-t border-stone-300 pt-1.5 text-xs text-stone-500 dark:border-stone-600 dark:text-stone-400">{m.note ?? "Automatic summary built from your data."}</p>
              )}
              <p className={`mt-1 text-xs ${m.role === "user" ? "text-teal-100" : "text-stone-500 dark:text-stone-400"}`}>{new Date(m.at).toLocaleString()}</p>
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
        <label className="sr-only" htmlFor="assistant-q">
          Your question
        </label>
        <input
          id="assistant-q"
          className={`${field} flex-1`}
          value={text}
          maxLength={1000}
          onChange={(e) => setText(e.target.value)}
          placeholder="Ask the agents anything about your marketing..."
          autoComplete="off"
        />
        <button
          type="submit"
          disabled={pending || !text.trim()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-teal-700 px-4 py-2 text-sm font-medium text-white hover:bg-teal-800 disabled:opacity-50"
        >
          <Send className="size-4" aria-hidden /> Ask
        </button>
      </form>
    </div>
  );
}
