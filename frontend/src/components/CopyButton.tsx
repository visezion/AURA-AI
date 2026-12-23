import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { useToast } from "./Toast";
import { Button } from "./ui";

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const toast = useToast();
  const [done, setDone] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setDone(true);
      window.setTimeout(() => setDone(false), 2000);
    } catch {
      toast.error("Could not copy automatically. Select the text and copy it manually.");
    }
  };
  return (
    <Button onClick={() => void copy()} aria-label={`${label}${done ? " (copied)" : ""}`}>
      {done ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />} {done ? "Copied" : label}
    </Button>
  );
}

/** A value shown in a read-only box with a copy button (snippets, URLs, tokens). */
export function CopyBox({ value, label, multiline }: { value: string; label: string; multiline?: boolean }) {
  return (
    <div className="copybox">
      <span className="small muted">{label}</span>
      {multiline ? <pre tabIndex={0} aria-label={label}>{value}</pre> : <code tabIndex={0} aria-label={label}>{value}</code>}
      {/* Multi-line values copy with a final newline so the last pasted command runs too. */}
      <CopyButton value={multiline && !value.endsWith("\n") ? `${value}\n` : value} label={`Copy ${label.toLowerCase()}`} />
    </div>
  );
}
