import { useRef, type KeyboardEvent, type ReactNode } from "react";

export type TabDef<T extends string> = { key: T; label: string };

/** Accessible tab strip (roles, roving tabindex, arrow keys). The panel is rendered by the caller via children. */
export function Tabs<T extends string>({ tabs, value, onChange, label, idPrefix = "tab", children }: {
  tabs: TabDef<T>[]; value: T; onChange: (key: T) => void; label: string; idPrefix?: string; children: ReactNode;
}) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const onKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = -1;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    if (next < 0) return;
    event.preventDefault();
    onChange(tabs[next].key);
    refs.current[tabs[next].key]?.focus();
  };
  return (
    <>
      <div className="tabs" role="tablist" aria-label={label}>
        {tabs.map((t, i) => (
          <button
            key={t.key}
            ref={(node) => { refs.current[t.key] = node; }}
            type="button"
            role="tab"
            id={`${idPrefix}-${t.key}`}
            aria-selected={value === t.key}
            aria-controls={`${idPrefix}-panel`}
            tabIndex={value === t.key ? 0 : -1}
            className={`tab-btn${value === t.key ? " active" : ""}`}
            onClick={() => onChange(t.key)}
            onKeyDown={(e) => onKey(e, i)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${idPrefix}-panel`} aria-labelledby={`${idPrefix}-${value}`}>{children}</div>
    </>
  );
}
