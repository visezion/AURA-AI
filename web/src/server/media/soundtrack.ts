/**
 * Sound for generated videos, made from scratch so there is nothing to license: a music bed (pad chords, bass, light
 * drums, an optional arpeggio) in a mood picked for the story or product, short sound effects (a hit on the first
 * frame, a whoosh on every cut, a chime for the ending) and a mix that turns the music down while the voice speaks.
 * Pure functions on mono Float32 samples; the caller writes the WAV.
 */

export type Mood = "urgent" | "serious" | "bright" | "warm" | "epic";

type MoodSpec = {
  bpm: number;
  /** MIDI note of the key's root (bass octave). */
  root: number;
  /** Chord roots in semitones from the key, one per bar, and whether each chord is minor. */
  chords: { at: number; minor: boolean }[];
  /** "four": kick on every beat and a clap on 2 and 4; "half": kick on 1 and 3; "soft": kick on 1 only. */
  drums: "four" | "half" | "soft";
  arp: boolean;
};

const M = (at: number) => ({ at, minor: true });
const J = (at: number) => ({ at, minor: false });

export const MOODS: Record<Mood, MoodSpec> = {
  // i–VI–III–VII: tension that keeps moving (world events, politics)
  urgent: { bpm: 112, root: 45, chords: [M(0), J(8), J(3), J(10)], drums: "half", arp: true },
  // i–iv–VI–V: calm and serious (health, science)
  serious: { bpm: 92, root: 43, chords: [M(0), M(5), J(8), J(7)], drums: "soft", arp: false },
  // I–V–vi–IV: upbeat (tech, entertainment, products)
  bright: { bpm: 118, root: 48, chords: [J(0), J(7), M(9), J(5)], drums: "four", arp: true },
  // I–vi–IV–V: friendly (business, products)
  warm: { bpm: 100, root: 46, chords: [J(0), M(9), J(5), J(7)], drums: "half", arp: true },
  // i–VI–VII–i: driving (sports)
  epic: { bpm: 124, root: 40, chords: [M(0), J(8), J(10), M(0)], drums: "four", arp: true },
};

/** Music mood for a news category. */
export function moodFor(category: string): Mood {
  switch (category) {
    case "world":
    case "politics":
      return "urgent";
    case "health":
    case "science":
      return "serious";
    case "tech":
    case "entertainment":
      return "bright";
    case "sports":
      return "epic";
    default:
      return "warm";
  }
}

const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

/** Small seeded random generator (mulberry32), so a soundtrack can be made again exactly. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function addTone(buf: Float32Array, rate: number, start: number, dur: number, freq: number, amp: number, opts: { attack?: number; decay?: number; partials?: number[] } = {}): void {
  const a = Math.max(0.001, opts.attack ?? 0.005);
  const s0 = Math.max(0, Math.round(start * rate));
  const n = Math.min(buf.length - s0, Math.round(dur * rate));
  const parts = opts.partials ?? [1];
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const env = Math.min(1, t / a) * (opts.decay ? Math.exp(-t / opts.decay) : 1) * Math.min(1, (dur - t) / 0.03);
    let v = 0;
    for (let k = 0; k < parts.length; k++) v += parts[k]! * Math.sin(2 * Math.PI * freq * (k + 1) * t);
    buf[s0 + i]! += amp * env * v;
  }
}

function addKick(buf: Float32Array, rate: number, start: number, amp: number): void {
  const s0 = Math.round(start * rate);
  const n = Math.min(buf.length - s0, Math.round(0.32 * rate));
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const f = 45 + 75 * Math.exp(-t / 0.035);
    phase += (2 * Math.PI * f) / rate;
    buf[s0 + i]! += amp * Math.exp(-t / 0.12) * Math.sin(phase);
  }
}

/** Noise burst; `bright` 0..1 sets how much low end is removed (hats are bright, claps less so). */
function addNoise(buf: Float32Array, rate: number, start: number, dur: number, amp: number, decay: number, bright: number, rand: () => number): void {
  const s0 = Math.round(start * rate);
  const n = Math.min(buf.length - s0, Math.round(dur * rate));
  let prevIn = 0;
  let prevOut = 0;
  const a = 1 - bright * 0.75;
  for (let i = 0; i < n; i++) {
    const x = rand() * 2 - 1;
    const y = a * (prevOut + x - prevIn);
    prevIn = x;
    prevOut = y;
    buf[s0 + i]! += amp * Math.exp(-(i / rate) / decay) * y;
  }
}

/** A music bed `seconds` long. */
export function synthMusic(seconds: number, mood: Mood, rate = 24_000, seed = 1): Float32Array {
  const spec = MOODS[mood];
  const buf = new Float32Array(Math.max(1, Math.ceil(seconds * rate)));
  const rand = rng(seed);
  const beat = 60 / spec.bpm;
  const bar = beat * 4;
  const bars = Math.ceil(seconds / bar);
  for (let b = 0; b < bars; b++) {
    const ch = spec.chords[b % spec.chords.length]!;
    const t0 = b * bar;
    const root = spec.root + ch.at;
    const notes = [root + 12, root + 12 + (ch.minor ? 3 : 4), root + 19, root + 24];
    // pad: two slightly detuned voices per note, slow attack, fading at the bar line so chord changes do not click
    for (const note of notes) {
      for (const det of [0.998, 1.002]) addTone(buf, rate, t0, bar, hz(note) * det, 0.022, { attack: 0.35, partials: [1, 0.25] });
    }
    for (let e = 0; e < 8; e++) {
      const te = t0 + e * (beat / 2);
      // bass: eighth notes on the root, the last of the bar on the fifth
      addTone(buf, rate, te, beat / 2, hz(root + (e === 7 ? 7 : 0)), 0.11, { decay: 0.16, partials: [1, 0.35, 0.12] });
      // hats on the off-beats
      if (e % 2 === 1) addNoise(buf, rate, te, 0.08, 0.05, 0.025, 1, rand);
      // arpeggio across the chord
      if (spec.arp) addTone(buf, rate, te, beat / 2, hz(notes[[0, 1, 2, 3, 2, 1, 0, 2][e]!]! + 12), 0.03, { decay: 0.14, partials: [1, 0.3] });
    }
    for (let k = 0; k < 4; k++) {
      const tb = t0 + k * beat;
      if (spec.drums === "four" || (spec.drums === "half" && k % 2 === 0) || (spec.drums === "soft" && k === 0)) addKick(buf, rate, tb, 0.5);
      if (spec.drums === "four" && k % 2 === 1) addNoise(buf, rate, tb, 0.18, 0.12, 0.06, 0.55, rand);
    }
  }
  return normalize(buf, 0.9);
}

/** A whoosh: noise swept up through a band-pass filter, loudest at `peak` seconds in. */
export function whoosh(rate = 24_000, seconds = 0.45, peak = 0.3, seed = 7): Float32Array {
  const n = Math.round(seconds * rate);
  const out = new Float32Array(n);
  const rand = rng(seed);
  let low = 0;
  let band = 0;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const fc = 300 + 3000 * Math.min(1, t / seconds) ** 1.5;
    const f = 2 * Math.sin((Math.PI * Math.min(fc, rate / 7)) / rate);
    const x = rand() * 2 - 1;
    low += f * band;
    const high = x - low - 0.5 * band;
    band += f * high;
    const env = t < peak ? (t / peak) ** 2 : Math.exp(-(t - peak) / 0.06);
    out[i] = band * env;
  }
  return normalize(out, 0.9);
}

/** A deep hit for the first frame: falling sine plus a short burst of low noise. */
export function impact(rate = 24_000, seed = 11): Float32Array {
  const n = Math.round(0.9 * rate);
  const out = new Float32Array(n);
  const rand = rng(seed);
  let phase = 0;
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    phase += (2 * Math.PI * (38 + 80 * Math.exp(-t / 0.12))) / rate;
    lp += 0.25 * (rand() * 2 - 1 - lp);
    out[i] = Math.exp(-t / 0.35) * Math.sin(phase) + 0.6 * Math.exp(-t / 0.05) * lp;
  }
  return normalize(out, 0.95);
}

/** Two soft bell notes for the ending. */
export function chime(rate = 24_000): Float32Array {
  const out = new Float32Array(Math.round(1.6 * rate));
  addTone(out, rate, 0, 1.6, 880, 0.5, { decay: 0.5, partials: [1, 0, 0.3, 0, 0.12] });
  addTone(out, rate, 0.14, 1.4, 1318.5, 0.4, { decay: 0.45, partials: [1, 0, 0.25] });
  return normalize(out, 0.9);
}

function normalize(buf: Float32Array, peak: number): Float32Array {
  let max = 0;
  for (let i = 0; i < buf.length; i++) max = Math.max(max, Math.abs(buf[i]!));
  if (max > 0) for (let i = 0; i < buf.length; i++) buf[i] = (buf[i]! / max) * peak;
  return buf;
}

function addAt(dst: Float32Array, src: Float32Array, at: number, rate: number, gain: number): void {
  const s0 = Math.round(at * rate);
  for (let i = 0; i < src.length; i++) {
    const j = s0 + i;
    if (j >= 0 && j < dst.length) dst[j]! += src[i]! * gain;
  }
}

export type MixInput = {
  /** The narration, mono, at `rate`; may be empty for music only. */
  voice: Float32Array;
  rate: number;
  totalS: number;
  mood: Mood;
  /** Seconds where the picture cuts to a new shot: a whoosh lands on each. */
  cuts?: number[];
  /** A hit on the first frame (default true). */
  hit?: boolean;
  /** When the closing card starts: a chime plays and the music comes up. */
  outroAt?: number;
  seed?: number;
};

/** Music level: under the voice, and in pauses and the ending. */
export const MUSIC_UNDER_VOICE = 0.09;
export const MUSIC_ALONE = 0.24;

/** How loud the voice is around each sample (fast to rise, slow to fall), 0..1. */
export function voiceEnvelope(voice: Float32Array, rate: number, length: number): Float32Array {
  const env = new Float32Array(length);
  const up = 1 - Math.exp(-1 / (0.01 * rate));
  const down = 1 - Math.exp(-1 / (0.35 * rate));
  let e = 0;
  for (let i = 0; i < length; i++) {
    const x = i < voice.length ? Math.abs(voice[i]!) : 0;
    e += (x > e ? up : down) * (x - e);
    env[i] = e;
  }
  return env;
}

/**
 * Cleans a voice for broadcast: removes rumble below about 85 Hz, evens out loud and quiet words with gentle
 * compression (3:1 above -12 dB), then raises it to a steady peak.
 */
export function polishVoice(voice: Float32Array, rate: number, peak = 0.8): Float32Array {
  const out = new Float32Array(voice.length);
  const rc = 1 / (2 * Math.PI * 85);
  const a = rc / (rc + 1 / rate);
  let prevIn = 0;
  let prevOut = 0;
  let vmax = 0;
  for (let i = 0; i < voice.length; i++) {
    const y = a * (prevOut + voice[i]! - prevIn);
    prevIn = voice[i]!;
    prevOut = y;
    out[i] = y;
    vmax = Math.max(vmax, Math.abs(y));
  }
  if (vmax === 0) return out;
  for (let i = 0; i < out.length; i++) out[i] = out[i]! / vmax;
  const thr = 0.25;
  const up = 1 - Math.exp(-1 / (0.005 * rate));
  const down = 1 - Math.exp(-1 / (0.08 * rate));
  let e = 0;
  let max = 0;
  for (let i = 0; i < out.length; i++) {
    const x = Math.abs(out[i]!);
    e += (x > e ? up : down) * (x - e);
    const g = e > thr ? (thr + (e - thr) / 3) / e : 1;
    out[i] = out[i]! * g;
    max = Math.max(max, Math.abs(out[i]!));
  }
  if (max > 0) for (let i = 0; i < out.length; i++) out[i] = (out[i]! / max) * peak;
  return out;
}

/** Stereo sound: left and right channels. */
export type Stereo = [Float32Array, Float32Array];

/** Delay of the right channel for music and effects, so they sound wide while the voice stays in the middle. */
const WIDE_S = 0.012;

/**
 * Voice, music and effects in one stereo track: the voice cleaned and centred, the music ducked under it (dipping
 * just before each line starts, rising in pauses and on the closing card, fading out at the very end) and widened, a
 * hit on the first frame, a whoosh on each cut, a chime for the ending, then a gentle limiter.
 */
export function mixSoundtrack(m: MixInput): Stereo {
  const rate = m.rate;
  const n = Math.max(1, Math.ceil(m.totalS * rate));
  const voice = new Float32Array(n);
  voice.set(polishVoice(m.voice, rate).subarray(0, n));
  const out = new Float32Array(n);

  const music = synthMusic(m.totalS + 0.1, m.mood, rate, m.seed ?? 1);
  const env = voiceEnvelope(voice, rate, n);
  const ahead = Math.round(0.15 * rate);
  const fadeIn = 0.25 * rate;
  const fadeOut = Math.min(1.2, m.totalS / 4) * rate;
  let g = MUSIC_ALONE;
  const smooth = 1 - Math.exp(-1 / (0.08 * rate));
  const outroFrom = m.outroAt !== undefined ? Math.round(m.outroAt * rate) : n;
  for (let i = 0; i < n; i++) {
    const speaking = Math.min(1, Math.max(env[i]!, env[Math.min(n - 1, i + ahead)]!) / 0.06);
    const target = i >= outroFrom ? MUSIC_ALONE * 1.25 : MUSIC_ALONE - (MUSIC_ALONE - MUSIC_UNDER_VOICE) * speaking;
    g += smooth * (target - g);
    const edge = Math.min(1, i / fadeIn, (n - i) / fadeOut);
    out[i]! += music[i]! * g * edge;
  }
  if (m.hit !== false) addAt(out, impact(rate), 0, rate, 0.45);
  const w = whoosh(rate);
  for (const c of m.cuts ?? []) if (c > 0.3 && c < m.totalS - 0.2) addAt(out, w, c - 0.3, rate, 0.2);
  if (m.outroAt !== undefined && m.outroAt < m.totalS) addAt(out, chime(rate), m.outroAt, rate, 0.22);
  // music and effects slightly later on the right for width; the voice the same on both sides
  const d = Math.round(WIDE_S * rate);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    left[i] = limit(voice[i]! + out[i]!);
    right[i] = limit(voice[i]! + (i >= d ? out[i - d]! * 0.92 : 0));
  }
  return [left, right];
}

/** Soft limiter: transparent below 0.8, rounds peaks above it. */
const limit = (x: number) => {
  const a = Math.abs(x);
  return a > 0.8 ? Math.sign(x) * (0.8 + 0.2 * Math.tanh((a - 0.8) / 0.2)) : x;
};

/** Mono 16-bit PCM WAV bytes to samples (the format the narration is written in). */
export function decodeWav(bytes: Uint8Array): { pcm: Float32Array; rate: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(bytes[o]!, bytes[o + 1]!, bytes[o + 2]!, bytes[o + 3]!);
  if (bytes.byteLength < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("Not a WAV file");
  let rate = 24_000;
  let channels = 1;
  let bits = 16;
  let o = 12;
  while (o + 8 <= bytes.byteLength) {
    const id = tag(o);
    const size = view.getUint32(o + 4, true);
    if (id === "fmt ") {
      channels = view.getUint16(o + 10, true);
      rate = view.getUint32(o + 12, true);
      bits = view.getUint16(o + 22, true);
    } else if (id === "data") {
      if (bits !== 16) throw new Error("Only 16-bit WAV is supported");
      const end = Math.min(bytes.byteLength, o + 8 + size);
      const frames = Math.floor((end - o - 8) / (2 * channels));
      const pcm = new Float32Array(frames);
      for (let i = 0; i < frames; i++) pcm[i] = view.getInt16(o + 8 + i * 2 * channels, true) / 32768;
      return { pcm, rate };
    }
    o += 8 + size + (size % 2);
  }
  throw new Error("WAV has no audio data");
}

/** 16-bit PCM WAV, mono or stereo. */
export function encodeWav(pcm: Float32Array | Stereo, sampleRate: number): Uint8Array {
  const ch = Array.isArray(pcm) ? pcm : [pcm];
  const frames = ch[0]!.length;
  const bytes = frames * ch.length * 2;
  const buf = Buffer.alloc(44 + bytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + bytes, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(ch.length, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2 * ch.length, 28);
  buf.writeUInt16LE(2 * ch.length, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(bytes, 40);
  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (const c of ch) {
      buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, c[i] ?? 0)) * 32767), o);
      o += 2;
    }
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}
