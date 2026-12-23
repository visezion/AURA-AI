import { ShieldCheck, type LucideIcon } from "lucide-react";
import { MODULES } from "../modules";

export type NavEntry = { key: string; label: string; path: string; icon: LucideIcon; available: boolean; end?: boolean };

/** Extra entries shown only when a condition holds (e.g. the admin probe succeeded). Add new console entries here or in modules.ts. */
export const CONDITIONAL_NAV: { when: "admin"; entry: NavEntry }[] = [
  { when: "admin", entry: { key: "platform-admin", label: "Platform Admin", path: "/admin", icon: ShieldCheck, available: true } },
];

/** Module keys pinned to the mobile bottom dock (the rest live behind "More"). */
export const DOCK_KEYS = ["command-center", "content", "calendar", "analytics"];

export function buildNav(flags: { admin: boolean }): NavEntry[] {
  const base: NavEntry[] = MODULES.map((m) => ({ key: m.key, label: m.label, path: m.path, icon: m.icon, available: m.available, end: m.path === "/" }));
  return [...base, ...CONDITIONAL_NAV.filter((c) => flags[c.when]).map((c) => c.entry)];
}
