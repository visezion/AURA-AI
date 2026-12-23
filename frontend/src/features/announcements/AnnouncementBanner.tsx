import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useState } from "react";
import { api } from "../../api/client";

export type ActiveAnnouncement = { id: string; title: string; body: string; severity: string; starts_at: string; ends_at: string | null };
const KEY = "aura.dismissed-announcements";

export function readDismissed(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Platform announcements. Text is rendered as plain text; each one can be dismissed on this device. */
export function AnnouncementBanner() {
  const q = useQuery({
    queryKey: ["announcements", "active"],
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: ({ signal }) => api<ActiveAnnouncement[]>("GET", "/announcements/active", { signal }),
  });
  const [dismissed, setDismissed] = useState<string[]>(readDismissed);
  const visible = (q.data ?? []).filter((a) => !dismissed.includes(a.id));
  if (visible.length === 0) return null;
  const dismiss = (id: string) => {
    const next = [...dismissed, id].slice(-50);
    setDismissed(next);
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* storage unavailable: dismissal lasts for this session only */ }
  };
  return (
    <section aria-label="Announcements" className="announce-wrap">
      {visible.map((a) => (
        <div key={a.id} className={`announce announce-${a.severity}`} role={a.severity === "critical" ? "alert" : "status"}>
          <div><strong>{a.title}</strong><p>{a.body}</p></div>
          <button type="button" className="icon-btn" aria-label={`Dismiss announcement: ${a.title}`} onClick={() => dismiss(a.id)}><X size={16} aria-hidden="true" /></button>
        </div>
      ))}
    </section>
  );
}
