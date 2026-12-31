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
 * - Speed: text frames are drawn without shadows or gradients (an outline is several times faster; the shade is laid
 *   once by FFmpeg), about 0.1 s a frame, so a 30 second Short with a frame per word renders in under two minutes.
 *
 * Sources: YouTube inauthentic-content policy (support.google.com/youtube/answer/1311392), YouTube altered or
 * synthetic content (answer/14328491), TikTok AI-generated content and originality rules, Instagram original-content
 * guidance, Opus Clip retention data on Shorts and TikTok length, VidIQ on hooks and "viewed vs swiped away".
 */

/** Ways to open a video, rotated so no two videos in a row start the same way (templated videos are not recommended). */
export const OPENINGS = [
  "open with the single most surprising true fact in the story, as concretely as possible (a number, a name, a place)",
  "open with a short direct question the story answers, then answer it before the end",
  "open with the stakes: who this affects and how, in plain words",
  "open in the moment: where and when it happened, as if telling a friend",
  "open with the contrast: what people expected versus what actually happened",
] as const;

/** A stable pick from a list for a piece of text (the same story always gets the same choice; different stories vary). */
export function pickFor<T>(list: readonly T[], key: string): T {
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
  /** Longest one picture stays before the next cut, in seconds. */
  maxShotS: 3.4,
  /** Integrated loudness and true peak for the finished video. */
  lufs: -14,
  truePeak: -1,
} as const;
