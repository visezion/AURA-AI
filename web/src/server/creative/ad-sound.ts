import { decodeWav, encodeWav, mixSoundtrack, type Mood } from "../media/soundtrack";
import { pickFor, seedFor } from "../media/video-craft";
import { DEFAULT_VOICE, narrate, ttsAvailable, type Narration } from "../shorts/tts";
import type { AdScene } from "./copy";
import { planAdTimeline } from "./video";

/** What the narrator says over a scene: its own line, or the headline and caption read together. */
export function adLine(s: Pick<AdScene, "headline" | "caption" | "say">): string {
  const say = s.say?.trim();
  if (say) return say;
  const h = s.headline.trim();
  return /[.!?…]$/.test(h) ? `${h} ${s.caption.trim()}` : `${h}. ${s.caption.trim()}`;
}

/** Seconds of quiet before the narrator speaks in a scene (after the scene's transition has started). */
const LEAD_FIRST_S = 0.15;
const LEAD_S = 0.35;
const TAIL_S = 0.45;

export type AdSound = {
  plan: ReturnType<typeof planAdTimeline>;
  wav: Uint8Array;
  narrated: boolean;
  voice?: string;
  note?: string;
};

/**
 * Places each scene's narration at the start of its scene, so the voice and pictures change together.
 * Pure: takes the joined narration (one segment per scene) and returns the timeline and a voice track.
 */
export function placeNarration(scenes: AdScene[], narration: Pick<Narration, "wav" | "segments">): { plan: ReturnType<typeof planAdTimeline>; voice: Float32Array; rate: number } {
  const { pcm, rate } = decodeWav(narration.wav);
  const lengths = narration.segments.map((s) => s.end - s.start);
  const plan = planAdTimeline(scenes, lengths.map((d, i) => d + (i === 0 ? LEAD_FIRST_S : LEAD_S) + TAIL_S));
  const voice = new Float32Array(Math.ceil(plan.totalS * rate));
  narration.segments.forEach((seg, i) => {
    const from = Math.round(seg.start * rate);
    const to = Math.min(pcm.length, Math.round(seg.end * rate));
    const at = Math.round((plan.cues[i]!.start + (i === 0 ? LEAD_FIRST_S : LEAD_S)) * rate);
    if (at >= voice.length) return;
    voice.set(pcm.subarray(from, Math.min(to, from + (voice.length - at))), at);
  });
  plan.cues.forEach((c, i) => (c.text = adLine(scenes[i]!)));
  return { plan, voice, rate };
}

/**
 * The ad's sound: a narrator telling the scenes as one short story (English only; the Kokoro voices are English)
 * over music that ducks under the voice, a hit on the first frame, a whoosh on every scene change and a chime on
 * the call to action. Without a voice here (other languages, or no Kokoro on this server) it is music and effects.
 */
export async function adSoundtrack(scenes: AdScene[], opts: { language: string; key: string; narrate?: typeof narrate; ttsAvailable?: typeof ttsAvailable }): Promise<AdSound> {
  const mood: Mood = pickFor(["warm", "bright"] as const, opts.key);
  const seed = seedFor(opts.key);
  const mix = (plan: ReturnType<typeof planAdTimeline>, voice: Float32Array, rate: number) =>
    encodeWav(
      mixSoundtrack({
        voice,
        rate,
        totalS: plan.totalS,
        mood,
        seed,
        cuts: plan.cues.slice(1).map((c) => c.start + 0.25),
        outroAt: plan.cues[plan.cues.length - 1]?.start,
      }),
      rate,
    );
  let note: string | undefined;
  if (opts.language === "en" && (await (opts.ttsAvailable ?? ttsAvailable)())) {
    try {
      const n = await (opts.narrate ?? narrate)(scenes.map(adLine), DEFAULT_VOICE);
      if (n.segments.length === scenes.length) {
        const placed = placeNarration(scenes, n);
        return { plan: placed.plan, wav: mix(placed.plan, placed.voice, placed.rate), narrated: true, voice: DEFAULT_VOICE };
      }
      note = "Narration did not line up with the scenes; the ad has music only.";
    } catch (e) {
      note = `Narration failed (${e instanceof Error ? e.message.slice(0, 120) : "unknown error"}); the ad has music only.`;
    }
  } else if (opts.language !== "en") note = "No narrator voice for this language yet; the ad has music and subtitles.";
  const plan = planAdTimeline(scenes);
  return { plan, wav: mix(plan, new Float32Array(0), 24_000), narrated: false, ...(note ? { note } : {}) };
}
