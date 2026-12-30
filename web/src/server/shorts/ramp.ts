/**
 * How many news Shorts a day. It starts small and only grows while the channel is healthy: real views on the videos
 * already out, and nothing removed or refused by YouTube. Any removal halves the pace at once; weak views step it down.
 * YouTube's spam policy punishes channels that flood the platform, so the pace is earned, never assumed.
 */
export const NEWS_START = 5;
export const NEWS_MIN = 3;
export const NEWS_MAX = 20;
const STEP = 2;
/** Median views (videos two to seven days old) that earn a step up, and the floor below which the pace steps down. */
export const GROW_AT_VIEWS = 150;
export const SHRINK_BELOW_VIEWS = 20;
/** Days between two increases, so each new pace is seen for a while before the next. */
const GROW_EVERY_DAYS = 3;
const SHRINK_EVERY_DAYS = 2;

export type RampStats = {
  /** Videos two to seven days old with view counts. */
  measured: number;
  medianViews: number;
  /** Videos YouTube removed, or uploads it refused, in the last seven days. */
  removed: number;
};

export type RampDecision = { perDay: number; changed: boolean; note: string };

export const clampPerDay = (n: number | undefined): number => Math.min(NEWS_MAX, Math.max(NEWS_MIN, Math.round(Number.isFinite(n) ? n! : NEWS_START)));

export function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** The next daily pace from the channel's numbers. `lastChange` is when the pace last moved (null = never). */
export function nextPerDay(current: number | undefined, stats: RampStats, lastChange: Date | null, now: Date): RampDecision {
  const cur = clampPerDay(current);
  const days = lastChange ? (now.getTime() - lastChange.getTime()) / 86_400_000 : Infinity;
  if (stats.removed > 0) {
    const perDay = Math.max(NEWS_MIN, Math.floor(cur / 2));
    return { perDay, changed: perDay !== cur, note: `${stats.removed} video(s) removed or refused by YouTube in the last 7 days: pace halved to ${perDay} a day.` };
  }
  // Not enough evidence yet: keep the pace until a day's worth of videos has had two days to collect views.
  if (stats.measured < Math.min(cur, NEWS_START)) return { perDay: cur, changed: false, note: `Holding at ${cur} a day: ${stats.measured} video(s) old enough to judge so far.` };
  if (stats.medianViews >= GROW_AT_VIEWS && cur < NEWS_MAX) {
    if (days < GROW_EVERY_DAYS) return { perDay: cur, changed: false, note: `Views are healthy (median ${Math.round(stats.medianViews)}); the next step up comes ${GROW_EVERY_DAYS} days after the last change.` };
    const perDay = Math.min(NEWS_MAX, cur + STEP);
    return { perDay, changed: true, note: `Median ${Math.round(stats.medianViews)} views over ${stats.measured} videos and no removals: pace raised to ${perDay} a day.` };
  }
  if (stats.medianViews < SHRINK_BELOW_VIEWS && cur > NEWS_MIN && stats.measured >= 2 * NEWS_START) {
    if (days < SHRINK_EVERY_DAYS) return { perDay: cur, changed: false, note: `Views are low (median ${Math.round(stats.medianViews)}); waiting before slowing down again.` };
    const perDay = Math.max(NEWS_MIN, cur - STEP);
    return { perDay, changed: true, note: `Median only ${Math.round(stats.medianViews)} views over ${stats.measured} videos: pace lowered to ${perDay} a day so each video gets more care.` };
  }
  return { perDay: cur, changed: false, note: `Holding at ${cur} a day (median ${Math.round(stats.medianViews)} views over ${stats.measured} videos; ${GROW_AT_VIEWS}+ raises it).` };
}

/**
 * Publishing times (UTC) for n videos in one day: spread evenly from 06:00 to 23:00 UTC, which covers mornings in
 * Europe and Africa through evenings in the Americas.
 */
export function slotTimes(dayStart: Date, n: number): Date[] {
  const first = 6;
  const span = 17;
  const gap = span / Math.max(1, n);
  return Array.from({ length: n }, (_, i) => new Date(dayStart.getTime() + Math.round((first + gap * (i + 0.5)) * 60) * 60_000));
}
