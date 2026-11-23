/** The format speech recognition takes: 16 kHz, mono, -1 to 1. */
export const IN_RATE = 16_000;

/** Loudness in dB (0 is the maximum, silence is -100). */
export function volumeDb(samples: Float32Array): number {
  if (samples.length === 0) return -100;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  const rms = Math.sqrt(sum / samples.length);
  return rms > 0 ? Math.max(-100, 20 * Math.log10(rms)) : -100;
}

export type Utterance = {
  /** The whole utterance (16 kHz mono). */
  samples: Float32Array;
  /** Audio length. */
  durationMs: number;
  /** When speech started (for a quiet start, when the quiet voice started), and when the last voice arrived. */
  startedAt: number;
  lastAudioAt: number;
  /** Loudness of the parts above the floor (mean and peak, dB). A guide for choosing the floor. */
  avgDb: number;
  peakDb: number;
  /** Whether the utterance started from sustained quiet voice. */
  quiet: boolean;
  /** Length of the voiced parts (audio above the floor). */
  voicedMs: number;
};

/** Loudness verdict. */
export type Loudness = {
  /** Whether it was quiet speech. */
  quiet: boolean;
  /** Why. */
  reason: 'quiet_start' | null;
};

/**
 * Decides whether an utterance was quiet. Only an utterance that started from sustained quiet voice
 * (never reaching the normal floor) counts as quiet.
 *
 * Counting "mean below the normal floor" as quiet too was dropped: on real hardware the mean of normal
 * speech spread over -17 to -24 dB, so almost every utterance became quiet (measured 2026-11-14).
 */
export function judgeLoudness(u: Pick<Utterance, 'quiet'>): Loudness {
  return u.quiet ? { quiet: true, reason: 'quiet_start' } : { quiet: false, reason: null };
}

export type SegmenterOptions = {
  /** A gap in the voice this long ends the utterance. */
  endSilenceMs: number;
  /** Maximum length of one utterance. Cut there when exceeded. */
  maxMs: number;
  /** Loudness floor for voice (dB). A function so it can change at runtime. */
  minVolumeDb?: () => number;
  /** Floor for quiet voice (dB). Without it, quiet voice is not handled. */
  quietMinDb?: () => number;
  /** Quiet voice lasting this long starts an utterance. */
  quietSustainMs?: number;
  /**
   * A gap this long while speaking calls onPause (so a reply can start before the end is final).
   * 0 or unset: never called.
   */
  pauseMs?: number;
};

/** Audio just before speech starts is included this far back (so the first sound is not cut). */
const PRE_ROLL_PACKETS = 5; // 100 ms
/** Upper limit of buffered quiet-voice candidates. */
const QUIET_BUFFER_MAX_MS = 10_000;

const msOf = (chunks: Float32Array[]) => (chunks.reduce((n, c) => n + c.length, 0) / IN_RATE) * 1000;

/**
 * Finds utterance boundaries.
 *
 * Tuned for Discord, which sends no audio while the other person is silent (their client detects voice). So
 * "audio starts arriving" means speech started and "no audio for a while" means it ended.
 * Packets normally arrive every 20 ms but jitter up to the 60 ms range (measured in the old bot's M0),
 * so the end check leaves some margin.
 *
 * Discord's detection also sends noise and breath, so there are two loudness floors:
 *   - the normal floor (minVolumeDb): above it, speech starts right away.
 *   - the quiet floor (quietMinDb): sound above it for quietSustainMs counts as mumbling, and the
 *     utterance starts back where the quiet voice began. A short noise does not start one.
 * While speaking, the quiet floor decides whether the voice continues (so fading endings are not cut).
 */
export class UtteranceSegmenter {
  private chunks: Float32Array[] = [];
  private length = 0;
  private startedAt = 0;
  private lastLoudAt = 0;
  private active = false;
  private quietStart = false;
  private preRoll: Float32Array[] = [];
  /** Quiet-voice candidates: sound below the normal floor but above the quiet floor, gaps included. */
  private quietBuf: Float32Array[] = [];
  private quietBufLoud = 0; // samples in the buffer that were above the quiet floor
  private quietBufStartedAt = 0;
  private lastQuietAt = 0;
  private loudPower = 0;
  private loudSamples = 0;
  private peak = -100;

  onStart: ((at: number) => void) | null = null;
  onEnd: ((u: Utterance) => void) | null = null;
  /** The voice paused for pauseMs (the end is not decided yet). samples is the audio so far. */
  onPause: ((samples: Float32Array) => void) | null = null;
  /** Voice arrived again after onPause. */
  onResume: (() => void) | null = null;
  private paused = false;
  /** Overrides the end gap for this utterance only (when end-of-turn detection says "more is coming", 2026-11-21). */
  private endAfterMs: number | null = null;

  constructor(private readonly opts: SegmenterOptions) {}

  /**
   * Sets how long the current gap must last before the utterance ends (reset when voice arrives again).
   * Used when end-of-turn detection (Smart Turn) says the speaker is likely to continue.
   */
  holdEnd(ms: number): void {
    if (this.active) this.endAfterMs = ms;
  }

  get speaking(): boolean {
    return this.active;
  }

  /** When the last voice (above the quiet floor) of the current utterance arrived. */
  get lastAudibleAt(): number {
    return this.lastLoudAt;
  }

  /** Audio length of the current utterance so far. */
  get elapsedAudioMs(): number {
    return (this.length / IN_RATE) * 1000;
  }

  /** Audio arrived: one packet (usually 20 ms) of 16 kHz mono in -1..1. The voice driver converts its own format. */
  push(mono: Float32Array, now: number): void {
    const db = volumeDb(mono);
    const normalMin = this.opts.minVolumeDb?.() ?? -100;
    const quietMin = Math.min(this.opts.quietMinDb?.() ?? normalMin, normalMin);
    const loud = db >= normalMin;
    const audible = db >= quietMin;

    if (!this.active) {
      if (loud) {
        // Clear voice. Include the buffered quiet voice and the audio before it as the head
        const lead = this.quietBuf.length > 0 ? [...this.preRoll, ...this.quietBuf] : this.preRoll;
        this.begin(this.quietBuf.length > 0 ? this.quietBufStartedAt : now, lead, false);
      } else if (audible && this.opts.quietMinDb) {
        // Quiet voice. Do not start yet; see whether it continues
        if (this.quietBuf.length === 0) this.quietBufStartedAt = now;
        this.quietBuf.push(mono);
        this.quietBufLoud += mono.length;
        this.lastQuietAt = now;
        if (msOf(this.quietBuf) > QUIET_BUFFER_MAX_MS) this.quietBuf.shift();
        if ((this.quietBufLoud / IN_RATE) * 1000 >= (this.opts.quietSustainMs ?? 2500)) {
          this.begin(this.quietBufStartedAt, [...this.preRoll, ...this.quietBuf], true);
          this.lastLoudAt = now;
          this.recordLoud(mono.length, db);
        }
        return;
      } else {
        if (this.quietBuf.length > 0) {
          this.quietBuf.push(mono); // keep the small sounds between quiet voice as part of the candidate
        } else {
          this.preRoll.push(mono);
          if (this.preRoll.length > PRE_ROLL_PACKETS) this.preRoll.shift();
        }
        return;
      }
    }
    this.chunks.push(mono);
    this.length += mono.length;
    if (audible) {
      this.lastLoudAt = now;
      this.recordLoud(mono.length, db);
      this.endAfterMs = null;
      if (this.paused) {
        this.paused = false;
        this.onResume?.();
      }
    }
    if (this.elapsedAudioMs >= this.opts.maxMs) this.finish();
  }

  /** Call regularly. Ends the utterance after a gap, and drops quiet-voice candidates after a gap. */
  tick(now: number): void {
    if (this.active && now - this.lastLoudAt >= (this.endAfterMs ?? this.opts.endSilenceMs)) this.finish();
    else if (this.active && !this.paused && this.opts.pauseMs && now - this.lastLoudAt >= this.opts.pauseMs) {
      this.paused = true;
      this.onPause?.(this.snapshot());
    }
    if (!this.active && this.quietBuf.length > 0 && now - this.lastQuietAt >= this.opts.endSilenceMs) this.dropQuiet();
  }

  private begin(at: number, lead: Float32Array[], quiet: boolean): void {
    this.active = true;
    this.paused = false;
    this.endAfterMs = null;
    this.quietStart = quiet;
    this.startedAt = at;
    this.chunks = quiet ? lead : [...lead];
    this.length = this.chunks.reduce((n, c) => n + c.length, 0);
    this.preRoll = [];
    this.loudPower = 0;
    this.loudSamples = 0;
    this.peak = -100;
    // Count the buffered quiet voice in the loudness stats too
    for (const c of this.quietBuf) {
      const d = volumeDb(c);
      if (d >= Math.min(this.opts.quietMinDb?.() ?? -100, this.opts.minVolumeDb?.() ?? -100)) this.recordLoud(c.length, d);
    }
    this.dropQuiet();
    this.onStart?.(at);
  }

  private recordLoud(samples: number, db: number): void {
    this.loudPower += 10 ** (db / 10) * samples;
    this.loudSamples += samples;
    this.peak = Math.max(this.peak, db);
  }

  private dropQuiet(): void {
    this.quietBuf = [];
    this.quietBufLoud = 0;
  }

  /**
   * The audio so far (for transcribing while the person speaks).
   * With maxMs, returns up to that length starting at fromMs (an offset from the start of the utterance).
   */
  snapshot(maxMs?: number, fromMs = 0): Float32Array {
    const from = Math.min(this.length, Math.max(0, Math.round((fromMs / 1000) * IN_RATE)));
    const rest = this.length - from;
    const limit = maxMs === undefined ? rest : Math.min(rest, Math.round((maxMs / 1000) * IN_RATE));
    const out = new Float32Array(limit);
    let pos = 0; // offset from the start of the utterance
    let at = 0; // samples written to out
    for (const c of this.chunks) {
      if (at >= limit) break;
      const end = pos + c.length;
      if (end > from) {
        const s0 = Math.max(0, from - pos);
        const n = Math.min(c.length - s0, limit - at);
        out.set(c.subarray(s0, s0 + n), at);
        at += n;
      }
      pos = end;
    }
    return out;
  }

  private finish(): void {
    const u: Utterance = {
      samples: this.snapshot(),
      durationMs: this.elapsedAudioMs,
      startedAt: this.startedAt,
      lastAudioAt: this.lastLoudAt,
      avgDb: this.loudSamples > 0 ? 10 * Math.log10(this.loudPower / this.loudSamples) : -100,
      peakDb: this.peak,
      quiet: this.quietStart,
      voicedMs: (this.loudSamples / IN_RATE) * 1000,
    };
    this.active = false;
    this.paused = false;
    this.chunks = [];
    this.length = 0;
    this.onEnd?.(u);
  }
}
