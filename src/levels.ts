import { volumeDb } from './segmenter.ts';

export type AdaptOptions = {
  /** The floor sits this far below the median of their voice (dB). */
  marginDb: number;
  /** The floor never goes outside these (dB). */
  minDb: number;
  maxDb: number;
  /** How much of their audio (ms) is kept for the median, and how much is needed before it is used. */
  windowMs: number;
  afterMs: number;
  /**
   * Which share of their levels stands for their voice (left out: 0.5, the median). Higher when Discord also
   * sends their quieter sound (breath, the room) between words, so the median is more that than voice
   * (2026-12-06, the owner's new microphone: the median 30 dB below their voice).
   */
  share?: number;
};

/** One packet is about 20 ms. */
const PACKET_MS = 20;
/** Packets quieter than this are not voice at all (silence Discord still sent). */
const SILENT_DB = -70;

/**
 * Follows one person's loudness: the median of their recent packets (Discord sends audio only while their
 * client hears voice, so almost all of it is voice). The floors for them move with it: a quiet speaker gets a
 * lower floor, a loud one a higher floor, within bounds. Nothing is kept but the levels (2026-11-25, the owner).
 */
export class LevelTracker {
  private readonly ring: Float32Array;
  private n = 0;
  private at = 0;
  private cached: number | null = null;
  private sinceSort = 0;

  constructor(private readonly o: AdaptOptions) {
    this.ring = new Float32Array(Math.max(1, Math.round(o.windowMs / PACKET_MS)));
  }

  /** Adds one packet; returns its level (dB). */
  push(samples: Float32Array): number {
    const db = volumeDb(samples);
    if (db <= SILENT_DB) return db;
    this.ring[this.at] = db;
    this.at = (this.at + 1) % this.ring.length;
    if (this.n < this.ring.length) this.n++;
    this.sinceSort++;
    return db;
  }

  /** Audio heard so far (ms, up to the window). */
  get heardMs(): number {
    return this.n * PACKET_MS;
  }

  /**
   * Their median kept from the last run (dB), used until enough of their voice is heard in this one, so a
   * restart does not put the floors back to the base (2026-12-06, the owner: a quiet microphone went unheard
   * after each restart). Only the number is kept.
   */
  kept: number | null = null;
  /** The median heard in this run (dB), or null before enough was heard. To keep for the next run. */
  get heardMedian(): number | null {
    return this.heardMs < this.o.afterMs ? null : this.median;
  }
  /** Whether the median now is the kept one (not enough heard in this run yet). */
  get fromKept(): boolean {
    return this.heardMs < this.o.afterMs && this.kept !== null;
  }
  /** The median of their recent voice (dB): kept from the last run before enough was heard, else null. */
  get median(): number | null {
    if (this.heardMs < this.o.afterMs) return this.kept;
    if (this.cached === null || this.sinceSort >= 50) {
      this.sorted = Array.from(this.ring.subarray(0, this.n)).sort((x, y) => x - y);
      this.cached = this.at_(this.o.share ?? 0.5);
      this.sinceSort = 0;
    }
    return this.cached;
  }
  private sorted: number[] = [];
  private at_(q: number): number {
    const a = this.sorted;
    return a[Math.min(a.length - 1, Math.floor(a.length * q))]!;
  }
  /** How their levels spread in this run (dB at 10%, 50% and 90%), or null before anything was heard. */
  spread(): { p10: number; p50: number; p90: number } | null {
    if (this.n === 0) return null;
    this.sorted = Array.from(this.ring.subarray(0, this.n)).sort((x, y) => x - y);
    return { p10: this.at_(0.1), p50: this.at_(0.5), p90: this.at_(0.9) };
  }

  /**
   * Their floors: the median less the margin, kept within bounds; the quiet floor the same distance below it as
   * in the base. Before enough was heard, the base.
   */
  floors(base: { minVolumeDb: number; quietMinDb: number }): { minVolumeDb: number; quietMinDb: number; adapted: boolean } {
    const m = this.median;
    if (m === null) return { ...base, adapted: false };
    const min = Math.min(this.o.maxDb, Math.max(this.o.minDb, m - this.o.marginDb));
    return { minVolumeDb: min, quietMinDb: min - (base.minVolumeDb - base.quietMinDb), adapted: true };
  }
}

/**
 * The sense of the room, from sound only: how many talk now, how much of the time someone talks and two or more
 * at once (moving averages over about half a minute), how many spoke in the last minute, and how loud it is.
 */
export class RoomSense {
  private busy = 0;
  private overlap = 0;
  private loud = -100;
  private lastTick: number | null = null;
  private readonly spoke = new Map<string, number>();
  talking = 0;

  constructor(private readonly tauMs = 30_000) {}

  /** A packet from someone (their level, dB). */
  heard(who: string, db: number, at: number): void {
    this.spoke.set(who, at);
    // the loudness follows quickly up and slowly down
    this.loud = db > this.loud ? this.loud + (db - this.loud) * 0.2 : this.loud + (db - this.loud) * 0.01;
  }

  /** Every 20 ms: how many are in the middle of an utterance now. */
  tick(talking: number, at: number): void {
    this.talking = talking;
    const dt = this.lastTick === null ? 0 : at - this.lastTick;
    this.lastTick = at;
    if (dt <= 0) return;
    const k = 1 - Math.exp(-dt / this.tauMs);
    this.busy += ((talking >= 1 ? 1 : 0) - this.busy) * k;
    this.overlap += ((talking >= 2 ? 1 : 0) - this.overlap) * k;
    if (talking === 0) this.loud += (-100 - this.loud) * (1 - Math.exp(-dt / 10_000));
  }

  /** What it senses now. */
  read(at: number): { talking: number; speakers: number; busy: number; overlap: number; loudDb: number } {
    let speakers = 0;
    for (const [who, t] of this.spoke) {
      if (at - t <= 60_000) speakers++;
      else this.spoke.delete(who);
    }
    return { talking: this.talking, speakers, busy: this.busy, overlap: this.overlap, loudDb: this.loud };
  }
}
