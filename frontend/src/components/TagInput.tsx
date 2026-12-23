import { X } from "lucide-react";
import { useId, useState, type KeyboardEvent } from "react";

export function TagInput({ label, value, onChange, hint, placeholder }: { label: string; value: string[]; onChange: (next: string[]) => void; hint?: string; placeholder?: string }) {
  const id = useId();
  const [draft, setDraft] = useState("");

  const commit = (raw: string) => {
    const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) return;
    const merged = [...value];
    for (const part of parts) if (!merged.some((v) => v.toLowerCase() === part.toLowerCase())) merged.push(part);
    onChange(merged);
    setDraft("");
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      commit(draft);
    } else if (event.key === "Backspace" && draft === "" && value.length > 0) {
      onChange(value.slice(0, -1));
    }
  };

  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="tags">
        <ul aria-label={`${label} entries`}>
          {value.map((tag) => (
            <li key={tag} className="tag">
              {tag}
              <button type="button" aria-label={`Remove ${tag}`} onClick={() => onChange(value.filter((v) => v !== tag))}><X size={12} /></button>
            </li>
          ))}
        </ul>
        <input id={id} value={draft} placeholder={placeholder ?? "Type and press Enter"} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey} onBlur={() => commit(draft)} aria-describedby={hint ? `${id}-hint` : undefined} />
      </div>
      {hint && <p className="hint" id={`${id}-hint`}>{hint}</p>}
    </div>
  );
}
