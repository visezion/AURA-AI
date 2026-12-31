/**
 * What Aura knows about making short vertical videos people watch to the end, share and come back for. Gathered from
 * platform guidance (YouTube, TikTok, Instagram) and published creator studies (Dec 2026), and given to every AI call
 * that writes a video script. The renderer follows the same numbers: a new picture every 2 to 4 seconds, a punch-in
 * on each cut, two-to-four-word captions with the spoken word highlighted inside the safe area, music 18 to 25 dB
 * under the voice and ducked while it speaks, and a master at about -14 LUFS.
 *
 * How the renderers apply it (all free and local: Kokoro voice, FFmpeg, Satori, sound made in code, Wikimedia footage):
 * - Look: clean social style, never a newsroom one. No channel or personal name, date, badges or progress bars on
 *   screen; heavy bold captions (Montserrat ExtraBold, bundled) with a dark outline, the spoken word lit up.
 * - Motion: every cut lands with a short punch-in; photos move with eased (smoothstep) zooms and pans, video pushes in
 *   slowly; alternate cuts flash white; a caption pops in (rises, grows, fades in over three frames); the title scales
 *   in on the first frames; the picture fades to black at the very end; ad scenes push in slowly across both frames.
 * - Sound: the voice is cleaned (low cut at 85 Hz, 3:1 compression) and centred; generated music in a mood for the
 *   story ducks under it, dipping 0.15 s before each line; music and effects are widened in stereo (12 ms); a hit on
 *   the first frame, a whoosh on each cut, a chime on the closing card.
 * - Direction: a creative director (chooseCreative) picks a production style per story (energetic, cinematic,
 *   explainer, documentary, calm), which sets the motion, flashes, whooshes, pacing, voice speed and ending; somber
 *   stories are always calm. It never reuses the last videos' opening or story shape, and once a channel has results
 *   it favours the style with the best views, likes and comments while still trying the others.
 * - Quality gate: every finished video is measured (size, length, loudness, silence, black frames) before it can be
 *   saved; a failed footage render falls back to the plain version, and a failed video is never published.
 * - Speed: text frames are drawn without shadows or gradients (an outline is several times faster; the shade is laid
 *   once by FFmpeg), about 0.1 s a frame, so a 30 second Short with a frame per word renders in under two minutes.
 *
 * Sources: YouTube inauthentic-content policy (support.google.com/youtube/answer/1311392), YouTube altered or
 * synthetic content (answer/14328491), TikTok AI-generated content and originality rules, Instagram original-content
 * guidance, Opus Clip retention data on Shorts and TikTok length, VidIQ on hooks and "viewed vs swiped away".
 */

/** Ways to open a video; the creative director avoids the ones used by the last few videos (templated videos are not recommended). */
export const OPENINGS = [
  "open with the single most surprising true fact in the story, as concretely as possible (a number, a name, a place)",
  "open with a short direct question the story answers, then answer it before the end",
  "open with the stakes: who this affects and how, in plain words",
  "open in the moment: where and when it happened, as if telling a friend",
  "open with the contrast: what people expected versus what actually happened",
  "open with the result first, then explain how it came about",
  "open with an overlooked detail that changes how the story reads",
  "open with a common assumption the facts in the sources contradict",
] as const;

/** Shapes a story can take; the creative director varies them the same way as openings. */
export const STRUCTURES = [
  "hook, context, tension, reveal, what it means",
  "result, cause, evidence, what happens next",
  "question, what we know, the key detail, the answer",
  "expectation, contradiction, explanation, conclusion",
  "before, the turning point, after, why it matters",
  "the people affected, the challenge, the response, the outcome",
] as const;

/**
 * Production styles. Each sets how the video moves, cuts, sounds and ends, so effects are chosen for the story
 * instead of applied to every video: a sad story never gets flashes and hits, a sports story never feels sleepy.
 */
export type VideoStyle = {
  name: StyleName;
  /** For the script writer: how to tell it in this style. */
  narration: string;
  /** Zoom of the punch-in on a cut (0 for none). */
  punch: number;
  /** White flash on every nth cut (0 for never). */
  flashEvery: number;
  /** Whoosh on every cut, only where a new sentence starts, or never. */
  whoosh: "every" | "sentences" | "none";
  /** A hit on the first frame. */
  hit: boolean;
  /** Longest a picture stays before a cut, seconds. */
  maxShotS: number;
  /** How far video pushes in over a shot. */
  push: number;
  contrast: number;
  saturation: number;
  /** Captions pop in, or simply appear. */
  pop: boolean;
  /** Fade to black at the end, or cut (so the video loops cleanly into its first frame). */
  ending: "fade" | "cut";
  /** Narration speed for the voice (1 is normal). */
  speed: number;
};
export const STYLE_NAMES = ["energetic", "cinematic", "explainer", "documentary", "calm"] as const;
export type StyleName = (typeof STYLE_NAMES)[number];

export const VIDEO_STYLES: Record<StyleName, VideoStyle> = {
  energetic: {
    name: "energetic",
    narration: "Energetic and punchy: short sentences, momentum from line to line, a confident ending that makes people want the next video.",
    punch: 0.1, flashEvery: 3, whoosh: "every", hit: true, maxShotS: 2.8, push: 0.05, contrast: 1.08, saturation: 1.22, pop: true, ending: "cut", speed: 1.1,
  },
  cinematic: {
    name: "cinematic",
    narration: "Cinematic: set the scene with one vivid concrete image, let the tension build, deliver the reveal plainly and let it land.",
    punch: 0.04, flashEvery: 0, whoosh: "sentences", hit: true, maxShotS: 4, push: 0.06, contrast: 1.1, saturation: 1.1, pop: true, ending: "fade", speed: 1.0,
  },
  explainer: {
    name: "explainer",
    narration: "Clear explainer: one idea per sentence in a logical order, make the 'why' obvious, end on what it means for the viewer.",
    punch: 0.06, flashEvery: 0, whoosh: "sentences", hit: true, maxShotS: 3.4, push: 0.05, contrast: 1.07, saturation: 1.15, pop: true, ending: "fade", speed: 1.05,
  },
  documentary: {
    name: "documentary",
    narration: "Documentary: measured and evidence-led, name who said what, keep the tone neutral and let the facts carry the weight.",
    punch: 0, flashEvery: 0, whoosh: "none", hit: false, maxShotS: 4.5, push: 0.04, contrast: 1.05, saturation: 1.0, pop: false, ending: "fade", speed: 1.0,
  },
  calm: {
    name: "calm",
    narration: "Calm and respectful: plain, gentle sentences, no suspense devices, no bridges like 'here is the thing', focus on what happened and who is helping.",
    punch: 0, flashEvery: 0, whoosh: "none", hit: false, maxShotS: 5, push: 0.03, contrast: 1.03, saturation: 0.95, pop: false, ending: "fade", speed: 0.98,
  },
};

/** Styles that suit each news category (the first is the default). */
export const STYLES_FOR: Record<string, StyleName[]> = {
  world: ["documentary", "cinematic", "explainer"],
  politics: ["documentary", "explainer", "cinematic"],
  business: ["explainer", "documentary", "cinematic"],
  tech: ["explainer", "energetic", "cinematic"],
  science: ["explainer", "cinematic", "documentary"],
  health: ["explainer", "calm", "documentary"],
  sports: ["energetic", "cinematic"],
  entertainment: ["energetic", "cinematic", "explainer"],
  other: ["explainer", "cinematic", "energetic", "documentary"],
};

/** What earlier videos used and how each style performed (score: views plus weighted likes and comments). */
export type CreativeHistory = {
  /** Newest first. */
  recent: { style?: string; opening?: string; structure?: string }[];
  results: { style: string; score: number }[];
};
export type CreativePlan = { style: StyleName; opening: string; structure: string; why: string };

/** Fewest measured videos per style before its results steer the choice. */
export const MIN_STYLE_SAMPLES = 3;
/** Share of videos that go to the best-measured style; the rest keep trying the others. */
export const EXPLOIT_SHARE = 0.7;

/**
 * The creative director's choice for the next video: a style that suits the story (somber stories are always calm),
 * favouring the style that has done best on this channel once there is enough data while still trying others, never
 * the same style twice in a row when there is a choice; and an opening and structure the last videos did not use.
 */
export function chooseCreative(category: string, history: CreativeHistory, random: () => number = Math.random, somber = false): CreativePlan {
  const pick = <T>(list: readonly T[]): T => {
    if (!list.length) throw new Error("Nothing to choose from");
    return list[Math.min(list.length - 1, Math.floor(random() * list.length))]!;
  };
  const fresh = <T extends string>(list: readonly T[], used: (string | undefined)[]): T => {
    const left = list.filter((x) => !used.includes(x));
    return pick(left.length ? left : list);
  };
  const recent = history.recent.slice(0, 3);
  const opening = fresh(OPENINGS, recent.map((r) => r.opening));
  const structure = fresh(STRUCTURES, recent.map((r) => r.structure));
  if (somber) return { style: "calm", opening, structure, why: "somber story: calm style" };
  const allowed = STYLES_FOR[category] ?? STYLES_FOR.other!;
  const stats = new Map<string, { n: number; sum: number }>();
  for (const r of history.results) {
    const s = stats.get(r.style) ?? { n: 0, sum: 0 };
    s.n++;
    s.sum += r.score;
    stats.set(r.style, s);
  }
  const measured = allowed.filter((st) => (stats.get(st)?.n ?? 0) >= MIN_STYLE_SAMPLES).map((st) => ({ st, avg: stats.get(st)!.sum / stats.get(st)!.n }));
  measured.sort((a, b) => b.avg - a.avg);
  const last = history.recent[0]?.style;
  if (measured.length >= 2 && random() < EXPLOIT_SHARE && measured[0]!.st !== last) {
    return { style: measured[0]!.st, opening, structure, why: `best measured style for ${category} (${Math.round(measured[0]!.avg)} average vs ${Math.round(measured[1]!.avg)})` };
  }
  const options = allowed.filter((st) => st !== last);
  const style = pick(options.length ? options : allowed);
  return { style, opening, structure, why: measured.length >= 2 ? `trying ${style} (exploring)` : `${style} suits ${category}; not enough results yet to compare styles` };
}

/** Score for a published video from its platform numbers. */
export function videoScore(m: Record<string, number> | null | undefined): number | null {
  if (!m || typeof m.views !== "number") return null;
  return m.views + 10 * (m.likes ?? 0) + 20 * (m.comments ?? 0) + 25 * (m.shares ?? 0);
}

/** A stable pick from a list for a piece of text (the same key always gets the same choice; it can repeat across keys). */
export function pickFor<T>(list: readonly T[], key: string): T {
  if (!list.length) throw new Error("pickFor needs a non-empty list");
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return list[(h >>> 0) % list.length]!;
}

/** A number from text, for seeding music and motion so each video sounds and moves a little differently. */
export function seedFor(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Storytelling rules for a narrated news Short (facts stay exactly as the sources give them). */
export const NEWS_STORY_CRAFT =
  "Tell it like a storyteller, not a newsreader: the hook opens a question in the viewer's mind; the next sentence sets the scene in one breath; " +
  "then the tension (what is at stake, who is affected, what is surprising); then the reveal that answers the hook; then what it means or what happens next. " +
  "Every sentence should make the viewer want the next one: use small bridges such as 'but', 'here is the thing', 'and that is not all' where they are true. " +
  "Speak to the viewer ('you') when natural. Sentences of 8 to 14 words, one idea each, concrete nouns and numbers from the sources, active voice. " +
  "No filler ('in today's video', 'let's dive in', 'hey guys'), no greetings, no 'breaking'. The first words of the hook carry the most important noun or number. " +
  "End so the last line leads naturally back to the start or invites the viewer to follow for what happens next, without promising anything the sources do not say. " +
  "The hook must be paid off by the end; never tease something the video does not deliver.";

/** Storytelling rules for a narrated product ad. */
export const AD_STORY_CRAFT =
  "The scenes tell one short story the viewer recognises themselves in: a moment of friction from their day, the turn (the product appears), " +
  "the payoff (what life looks like with it, with one concrete benefit per scene), then a warm, specific invitation. " +
  "The narrator speaks like a person telling a friend about something that helped them: 'you', short sentences of 6 to 14 words, no hype words " +
  "('revolutionary', 'game-changer', 'unlock'), no questions that only fish for engagement. Show the problem or the product in the first second, never a logo intro. " +
  "The hook line is said in the first second and makes someone stop scrolling.";

/** Numbers the renderers use (kept here so the guide and the code agree). */
export const CRAFT = {
  /** Longest one picture stays before the next cut, in seconds (the default; each style sets its own). */
  maxShotS: 3.4,
  /** Integrated loudness and true peak for the finished video. */
  lufs: -14,
  truePeak: -1,
} as const;
