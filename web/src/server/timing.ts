/**
 * When to post and when to send email, the way a marketing team plans it: in the audience's own time zone,
 * at the hours and on the days each platform's audience is active, and email only in business hours.
 *
 * The starting hours come from what industry scheduling studies commonly report for each platform
 * (weekday working-hour peaks for LinkedIn, X and Facebook; lunch and evening for Instagram and TikTok).
 * They are a starting point: once an account has enough measured posts, its own best hour wins (see playbook.ts).
 */
import type { Channel } from "@/db/schema";

export type AudienceZone = { key: string; label: string; tz: string | null };

/** Where a product's audience mostly lives. "worldwide" keeps UTC hours chosen for the Europe/Americas overlap. */
export const AUDIENCE_ZONES: AudienceZone[] = [
  { key: "worldwide", label: "Worldwide (Europe and the Americas)", tz: null },
  { key: "north_america_east", label: "North America, East (New York)", tz: "America/New_York" },
  { key: "north_america_west", label: "North America, West (Los Angeles)", tz: "America/Los_Angeles" },
  { key: "latin_america", label: "Latin America (São Paulo)", tz: "America/Sao_Paulo" },
  { key: "uk_ireland", label: "UK and Ireland (London)", tz: "Europe/London" },
  { key: "europe", label: "Western and Central Europe (Berlin)", tz: "Europe/Berlin" },
  { key: "turkey_cyprus", label: "Türkiye and Cyprus (Istanbul)", tz: "Europe/Istanbul" },
  { key: "west_africa", label: "West Africa (Lagos)", tz: "Africa/Lagos" },
  { key: "east_africa", label: "East Africa (Nairobi)", tz: "Africa/Nairobi" },
  { key: "southern_africa", label: "Southern Africa (Johannesburg)", tz: "Africa/Johannesburg" },
  { key: "middle_east", label: "Gulf (Dubai)", tz: "Asia/Dubai" },
  { key: "south_asia", label: "South Asia (India)", tz: "Asia/Kolkata" },
  { key: "southeast_asia", label: "Southeast Asia (Singapore)", tz: "Asia/Singapore" },
  { key: "east_asia", label: "East Asia (Tokyo)", tz: "Asia/Tokyo" },
  { key: "australia", label: "Australia (Sydney)", tz: "Australia/Sydney" },
];

export const zoneOf = (key: string | null | undefined): AudienceZone => AUDIENCE_ZONES.find((z) => z.key === key) ?? AUDIENCE_ZONES[0]!;

/** Main business time zone per country (ISO 3166-1 alpha-2), for email to an organisation in that country. */
export const COUNTRY_TZ: Record<string, string> = {
  US: "America/New_York", CA: "America/Toronto", MX: "America/Mexico_City", BR: "America/Sao_Paulo", AR: "America/Argentina/Buenos_Aires",
  CL: "America/Santiago", CO: "America/Bogota", PE: "America/Lima",
  GB: "Europe/London", IE: "Europe/Dublin", PT: "Europe/Lisbon", ES: "Europe/Madrid", FR: "Europe/Paris", BE: "Europe/Brussels",
  NL: "Europe/Amsterdam", LU: "Europe/Luxembourg", DE: "Europe/Berlin", AT: "Europe/Vienna", CH: "Europe/Zurich", IT: "Europe/Rome",
  DK: "Europe/Copenhagen", NO: "Europe/Oslo", SE: "Europe/Stockholm", FI: "Europe/Helsinki", IS: "Atlantic/Reykjavik",
  PL: "Europe/Warsaw", CZ: "Europe/Prague", SK: "Europe/Bratislava", HU: "Europe/Budapest", SI: "Europe/Ljubljana", HR: "Europe/Zagreb",
  RO: "Europe/Bucharest", BG: "Europe/Sofia", GR: "Europe/Athens", CY: "Asia/Nicosia", TR: "Europe/Istanbul", EE: "Europe/Tallinn",
  LV: "Europe/Riga", LT: "Europe/Vilnius", UA: "Europe/Kyiv", RS: "Europe/Belgrade", MT: "Europe/Malta",
  NG: "Africa/Lagos", GH: "Africa/Accra", SN: "Africa/Dakar", CI: "Africa/Abidjan", CM: "Africa/Douala", KE: "Africa/Nairobi",
  UG: "Africa/Kampala", TZ: "Africa/Dar_es_Salaam", RW: "Africa/Kigali", ET: "Africa/Addis_Ababa", ZA: "Africa/Johannesburg",
  EG: "Africa/Cairo", MA: "Africa/Casablanca", TN: "Africa/Tunis", DZ: "Africa/Algiers",
  AE: "Asia/Dubai", SA: "Asia/Riyadh", QA: "Asia/Qatar", IL: "Asia/Jerusalem", JO: "Asia/Amman",
  IN: "Asia/Kolkata", PK: "Asia/Karachi", BD: "Asia/Dhaka", LK: "Asia/Colombo", SG: "Asia/Singapore", MY: "Asia/Kuala_Lumpur",
  ID: "Asia/Jakarta", TH: "Asia/Bangkok", VN: "Asia/Ho_Chi_Minh", PH: "Asia/Manila", HK: "Asia/Hong_Kong", TW: "Asia/Taipei",
  CN: "Asia/Shanghai", JP: "Asia/Tokyo", KR: "Asia/Seoul", AU: "Australia/Sydney", NZ: "Pacific/Auckland",
};

export const DEFAULT_TZ = "Europe/London";

const validTz = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** Time zone for an email recipient: the organisation's country, else the product's audience, else London. */
export function recipientTz(country: string | null | undefined, zoneKey?: string | null): string {
  const byCountry = country ? COUNTRY_TZ[country.trim().toUpperCase()] : undefined;
  if (byCountry && validTz(byCountry)) return byCountry;
  return zoneOf(zoneKey).tz ?? DEFAULT_TZ;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Local hour, minute and weekday (0 = Sunday) of a moment in a time zone. */
export function localParts(at: Date, tz: string): { hour: number; minute: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "numeric", weekday: "short", hourCycle: "h23" }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { hour: Number(get("hour")) % 24, minute: Number(get("minute")), weekday: WEEKDAYS.indexOf(get("weekday")) };
}

/** Offset of a time zone from UTC in hours at a moment (e.g. +1 for Lagos, -5 or -4 for New York). */
export function tzOffsetHours(tz: string, at: Date): number {
  const p = localParts(at, tz);
  let diff = p.hour + p.minute / 60 - (at.getUTCHours() + at.getUTCMinutes() / 60);
  if (diff > 14) diff -= 24;
  if (diff < -12) diff += 24;
  return diff;
}

/** The UTC hour at which it is `localHour` in `tz` on the given day (whole hours; half-hour zones round down). */
export function localToUtcHour(localHour: number, tz: string, day: Date): number {
  const noon = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 12));
  return (((Math.floor(localHour - tzOffsetHours(tz, noon)) % 24) + 24) % 24);
}

/** How a channel's audience behaves at weekends: "skip" = no posts, "light" = half the usual number. */
export type WeekendRule = "skip" | "light" | "normal";

export type ChannelTiming = { localHours: number[]; weekend: WeekendRule; note: string };

/** Starting local hours per platform (best first) and the weekend rule. */
export const CHANNEL_TIMING: Partial<Record<Channel, ChannelTiming>> = {
  linkedin: { localHours: [8, 10, 12], weekend: "skip", note: "working-day mornings, Tuesday to Thursday strongest; professionals are offline at weekends" },
  x: { localHours: [9, 12, 17], weekend: "light", note: "weekday mornings and lunchtime" },
  facebook: { localHours: [9, 13, 15], weekend: "light", note: "weekday late morning to early afternoon" },
  instagram: { localHours: [11, 13, 19], weekend: "normal", note: "lunchtime and early evening" },
  tiktok: { localHours: [19, 21, 14], weekend: "normal", note: "evenings, when people scroll for entertainment" },
  bluesky: { localHours: [9, 13, 18], weekend: "normal", note: "morning, lunchtime and early evening" },
  mastodon: { localHours: [10, 14, 19], weekend: "normal", note: "late morning, afternoon and early evening" },
  blog: { localHours: [9], weekend: "skip", note: "weekday mornings, so the article is fresh for the working day" },
  threads: { localHours: [8, 12, 19], weekend: "normal", note: "morning commute, lunchtime and evening" },
  youtube: { localHours: [15, 18, 20], weekend: "normal", note: "afternoon upload so the video is picked up for the evening peak" },
  pinterest: { localHours: [20, 14, 21], weekend: "normal", note: "evenings and weekends, when people plan and browse" },
  telegram: { localHours: [9, 13, 19], weekend: "light", note: "morning, lunchtime and early evening" },
  reddit: { localHours: [8, 12, 17], weekend: "light", note: "weekday mornings, when posts collect votes before the day peaks" },
  google_business: { localHours: [9, 11], weekend: "skip", note: "weekday mornings, when people search for local businesses" },
};

export type SlotPlan = { bestUtc: number; guideUtc: number[]; weekend: WeekendRule; isWeekend: boolean; source: "measured" | "zone" | "worldwide"; tz: string | null };

/**
 * Posting hours (UTC) for one product's post on a channel on a given UTC day.
 * Measured hour (from the account's own numbers) first; otherwise the platform's local peak hours in the
 * product's audience time zone; "worldwide" keeps the platform's UTC hours.
 */
export function planSlots(channel: Channel, zoneKey: string | null | undefined, day: Date, measured: { bestHourUtc: number; hourSource: "measured" | "guidance" } | undefined, worldwideUtc: number[]): SlotPlan {
  const zone = zoneOf(zoneKey);
  const timing = CHANNEL_TIMING[channel];
  const weekend = timing?.weekend ?? "normal";
  const guideUtc = zone.tz && timing ? timing.localHours.map((h) => localToUtcHour(h, zone.tz!, day)) : worldwideUtc;
  const bestUtc = measured?.hourSource === "measured" ? measured.bestHourUtc : (guideUtc[0] ?? 9);
  // The weekend is the audience's local day at the moment the post goes out: east of UTC an early local hour
  // falls on the previous UTC day, so judging the UTC day would post on a local Saturday and skip a local Monday.
  const dayStart = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
  const isWeekend = isLocalWeekend(new Date(dayStart + bestUtc * 3_600_000), zone.tz);
  return { bestUtc, guideUtc, weekend, isWeekend, source: measured?.hourSource === "measured" ? "measured" : zone.tz ? "zone" : "worldwide", tz: zone.tz };
}

/** Whether a moment falls on Saturday or Sunday in the time zone (UTC when there is none). */
export function isLocalWeekend(at: Date, tz: string | null | undefined): boolean {
  const wd = tz ? localParts(at, tz).weekday : at.getUTCDay();
  return wd === 0 || wd === 6;
}

export type EmailKind = "outreach" | "nurture";

/**
 * Whether now is a good moment to send an email in the recipient's time zone.
 * Outreach (cold B2B): Monday to Friday, 9:00 to 12:00 and 14:00 to 16:00 local, not Monday before 10:00
 * and not Friday afternoon. Nurture (people who signed up): 9:00 to 18:00 on weekdays, 10:00 to 14:00 on Saturday.
 * Transactional email (welcome, confirmations) is not timed and goes out at once.
 */
export function emailWindow(tz: string, now: Date, kind: EmailKind): { ok: boolean; reason: string } {
  const { hour, weekday } = localParts(now, tz);
  const local = `${WEEKDAYS[weekday]} ${String(hour).padStart(2, "0")}:00 in ${tz}`;
  if (kind === "outreach") {
    const weekdayOk = weekday >= 1 && weekday <= 5;
    const hourOk = (hour >= 9 && hour < 12) || (hour >= 14 && hour < 16);
    const edge = (weekday === 1 && hour < 10) || (weekday === 5 && hour >= 12);
    return weekdayOk && hourOk && !edge
      ? { ok: true, reason: `business hours (${local})` }
      : { ok: false, reason: `Waiting for the recipient's business hours (it is ${local}; sends Monday to Friday 9:00 to 12:00 and 14:00 to 16:00 local).` };
  }
  const ok = (weekday >= 1 && weekday <= 5 && hour >= 9 && hour < 18) || (weekday === 6 && hour >= 10 && hour < 14);
  return ok ? { ok: true, reason: `good hour (${local})` } : { ok: false, reason: `Waiting for daytime in the recipient's time zone (it is ${local}).` };
}
