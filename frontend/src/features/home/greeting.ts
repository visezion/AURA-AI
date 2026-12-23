export function greetingFor(hour: number): string {
  if (hour < 5) return "Good evening";
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

export function firstNameOf(name: string | null | undefined): string {
  return (name ?? "").trim().split(/[\s@]/)[0] ?? "";
}

/** Up to two initials for the avatar: "Victor Oluwasusi" -> "VO", "victor@x.io" -> "V". */
export function initialsOf(name: string | null | undefined): string {
  const base = (name ?? "").split("@")[0].trim();
  const parts = base.split(/[\s._-]+/).filter(Boolean);
  const letters = parts.length >= 2 ? parts[0][0] + parts[1][0] : (parts[0] ?? "?").slice(0, 1);
  return letters.toUpperCase();
}

/** "0.00" -> "$0", "12.5" -> "$12.50". Unknown input is shown as-is. */
export function formatUsd(value: string | null | undefined): string {
  if (value == null) return "-";
  const n = Number(value);
  if (!Number.isFinite(n)) return `$${value}`;
  return n === 0 ? "$0" : `$${n.toFixed(2)}`;
}
