import { describe, expect, it } from 'vitest';
import { judgeLoudness, UtteranceSegmenter, volumeDb, type SegmenterOptions, type Utterance } from '../src/index.ts';

/** 20 ms of 16 kHz mono at one 16-bit level (what a voice driver pushes). */
const packet = (level: number) => new Float32Array(320).fill(level / 32768);

function setup(opts: SegmenterOptions = { endSilenceMs: 500, maxMs: 30_000 }) {
  const s = new UtteranceSegmenter(opts);
  const starts: number[] = [];
  const ends: Utterance[] = [];
  s.onStart = (at) => starts.push(at);
  s.onEnd = (u) => ends.push(u);
  return { s, starts, ends };
}

describe('utterance boundaries', () => {
  it('starts when audio arrives and ends after a 500 ms gap', () => {
    const { s, starts, ends } = setup();
    for (let t = 1000; t < 2000; t += 20) s.push(packet(1000), t); // speak for 1 s
    expect(starts).toEqual([1000]);
    expect(s.speaking).toBe(true);
    expect(s.elapsedAudioMs).toBe(1000);

    s.tick(2400); // 420 ms after the last audio (1980): not yet
    expect(ends).toHaveLength(0);
    s.tick(2480); // 500 ms gap
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ durationMs: 1000, startedAt: 1000, lastAudioAt: 1980 });
    expect(ends[0]!.samples.length).toBe(16000);
    expect(s.speaking).toBe(false);
  });

  it('stays one utterance when packet intervals jitter into the 60 ms range', () => {
    const { s, starts, ends } = setup();
    let t = 0;
    for (const gap of [20, 67, 20, 53, 64, 20, 20]) {
      s.push(packet(500), (t += gap));
      s.tick(t + 10);
    }
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(0);
  });

  it('audio after the end starts the next utterance', () => {
    const { s, starts, ends } = setup();
    s.push(packet(1), 0);
    s.tick(600);
    s.push(packet(2), 5000);
    s.push(packet(2), 5020);
    s.tick(5600);
    expect(starts).toEqual([0, 5000]);
    expect(ends.map((u) => u.durationMs)).toEqual([20, 40]);
    expect(ends[1]!.samples[0]).toBeCloseTo(2 / 32768, 6); // no audio from the previous utterance
  });

  it('gives the audio so far while speaking, optionally capped in length', () => {
    const { s } = setup();
    for (let i = 0; i < 100; i++) s.push(packet(i * 100), i * 20); // 2 s
    expect(s.snapshot().length).toBe(32000);
    const first = s.snapshot(700); // the first 700 ms only
    expect(first.length).toBe(11200);
    expect(first[0]).toBe(0);
    expect(first[11199]).toBeCloseTo((34 * 100) / 32768, 5);
    expect(s.speaking).toBe(true); // the utterance continues after a snapshot
  });

  it('cuts at the maximum length when speech goes on', () => {
    const { s, starts, ends } = setup({ endSilenceMs: 500, maxMs: 100 });
    for (let i = 0; i < 12; i++) s.push(packet(1), i * 20);
    expect(ends.map((u) => u.durationMs)).toEqual([100, 100]);
    expect(starts).toHaveLength(3);
  });
});

describe('loudness floor', () => {
  // amplitude -> dB: 3277 ~ -20 dB (normal voice), 328 ~ -40 dB (quiet sound), 33 ~ -60 dB (faint noise)
  const voice = () => packet(3277);
  const quiet = () => packet(328);
  const faint = () => packet(33);

  it('measures loudness in dB', () => {
    expect(volumeDb(voice())).toBeCloseTo(-20, 0);
    expect(volumeDb(quiet())).toBeCloseTo(-40, 0);
    expect(volumeDb(packet(0))).toBe(-100);
  });

  it('does not start on sound below the floor', () => {
    const { s, starts, ends } = setup({ endSilenceMs: 500, maxMs: 30_000, minVolumeDb: () => -50 });
    for (let t = 0; t < 2000; t += 20) s.push(faint(), t); // faint noise for 2 s
    s.tick(3000);
    expect(starts).toHaveLength(0);
    expect(ends).toHaveLength(0);
    expect(s.speaking).toBe(false);
  });

  it('starts on voice and includes 100 ms of the quiet sound just before it', () => {
    const { s, starts, ends } = setup({ endSilenceMs: 500, maxMs: 30_000, minVolumeDb: () => -50 });
    for (let t = 0; t < 400; t += 20) s.push(faint(), t);
    for (let t = 400; t < 1000; t += 20) s.push(voice(), t);
    s.tick(1600);
    expect(starts).toEqual([400]);
    expect(ends[0]!.durationMs).toBe(700); // 600 ms of voice + the 100 ms before it
    expect(ends[0]!.samples[0]).toBeCloseTo(33 / 32768, 5); // it begins with the quiet sound
  });

  it('ends 500 ms after the voice stops even if faint noise continues', () => {
    const { s, ends } = setup({ endSilenceMs: 500, maxMs: 30_000, minVolumeDb: () => -50 });
    for (let t = 0; t < 600; t += 20) s.push(voice(), t);
    for (let t = 600; t < 3000; t += 20) {
      s.push(faint(), t); // noise keeps arriving after speech
      s.tick(t);
    }
    expect(ends).toHaveLength(1);
    expect(ends[0]!.lastAudioAt).toBe(580);
    expect(ends[0]!.durationMs).toBeLessThanOrEqual(1120); // 600 ms of voice + up to 500 ms until the end check
  });

  it('reports the voiced length per utterance (quiet sound in between is not counted)', () => {
    const { s, ends } = setup({ endSilenceMs: 500, maxMs: 30_000, minVolumeDb: () => -50 });
    for (let t = 0; t < 200; t += 20) s.push(voice(), t);
    for (let t = 200; t < 400; t += 20) s.push(faint(), t);
    for (let t = 400; t < 500; t += 20) s.push(voice(), t);
    s.tick(1100);
    expect(ends[0]!.voicedMs).toBe(300);
    expect(ends[0]!.durationMs).toBe(500);
  });

  it('reports mean and peak loudness per utterance (a guide for the floor)', () => {
    const { s, ends } = setup({ endSilenceMs: 500, maxMs: 30_000, minVolumeDb: () => -50 });
    for (let t = 0; t < 400; t += 20) s.push(voice(), t);
    for (let t = 400; t < 600; t += 20) s.push(packet(10362), t); // a loud -10 dB voice
    for (let t = 600; t < 800; t += 20) s.push(faint(), t); // quiet sound is left out of the mean
    s.tick(2000);
    expect(ends[0]!.peakDb).toBeCloseTo(-10, 0);
    expect(ends[0]!.avgDb).toBeGreaterThan(-20);
    expect(ends[0]!.avgDb).toBeLessThan(-10);
  });

  it('the floor can change while running', () => {
    let min = -50;
    const { s, starts } = setup({ endSilenceMs: 500, maxMs: 30_000, minVolumeDb: () => min });
    s.push(quiet(), 0); // -40 dB is above -50, so it starts
    expect(starts).toHaveLength(1);
    s.tick(600);
    min = -30; // less sensitive
    s.push(quiet(), 1000);
    expect(starts).toHaveLength(1); // no start this time
    s.push(voice(), 1020);
    expect(starts).toHaveLength(2);
  });

  it('without a floor, every sound counts as voice', () => {
    const { s, starts } = setup();
    s.push(faint(), 0);
    expect(starts).toHaveLength(1);
  });
});

describe('quiet voice (mumbling)', () => {
  // amplitude -> dB: 3277 ~ -20 dB, 1036 ~ -30 dB (quiet voice), 33 ~ -60 dB (faint noise)
  const voice = () => packet(3277);
  const mumble = () => packet(1036);
  const faint = () => packet(33);
  const opts = (): SegmenterOptions => ({ endSilenceMs: 500, maxMs: 30_000, minVolumeDb: () => -20, quietMinDb: () => -35, quietSustainMs: 800 }); // 0.8 s here (default 2.5 s)

  it('quiet voice lasting 0.8 s starts an utterance back where it began', () => {
    const { s, starts, ends } = setup(opts());
    for (let t = 1000; t < 2500; t += 20) {
      s.push(mumble(), t);
      s.tick(t);
    }
    expect(starts).toEqual([1000]); // starts at the beginning of the quiet voice
    s.tick(3100);
    expect(ends).toHaveLength(1);
    expect(ends[0]!.quiet).toBe(true);
    expect(ends[0]!.durationMs).toBe(1500); // all of the quiet voice is included
    expect(ends[0]!.avgDb).toBeCloseTo(-30, 0);
  });

  it('quiet voice shorter than 0.8 s does not start and is dropped after a gap', () => {
    const { s, starts } = setup(opts());
    for (let t = 0; t < 600; t += 20) s.push(mumble(), t);
    s.tick(1200); // gap
    for (let t = 2000; t < 2400; t += 20) s.push(mumble(), t);
    s.tick(3000);
    expect(starts).toHaveLength(0); // 1 s in total, but separated by a gap
  });

  it('small sounds and short gaps within quiet voice count as one stretch', () => {
    const { s, starts, ends } = setup(opts());
    let t = 0;
    for (let i = 0; i < 25; i++) s.push(mumble(), (t += 20)); // 0.5 s
    for (let i = 0; i < 5; i++) s.push(faint(), (t += 20)); // 0.1 s of small sound
    t += 200; // 0.2 s gap
    s.tick(t);
    for (let i = 0; i < 20; i++) s.push(mumble(), (t += 20)); // 0.4 s
    expect(starts).toEqual([20]);
    s.tick(t + 600);
    expect(ends[0]!.durationMs).toBe(1000); // 0.9 s of quiet voice + 0.1 s between
  });

  it('starting quiet and turning into normal voice is one utterance', () => {
    const { s, starts, ends } = setup(opts());
    for (let t = 0; t < 400; t += 20) s.push(mumble(), t);
    for (let t = 400; t < 1000; t += 20) s.push(voice(), t);
    s.tick(1600);
    expect(starts).toEqual([0]); // normal voice starts it, including the buffered quiet voice
    expect(ends[0]!.durationMs).toBe(1000);
    expect(ends[0]!.quiet).toBe(false);
  });

  it('a normal start with a quiet ending is not cut', () => {
    const { s, ends } = setup(opts());
    for (let t = 0; t < 600; t += 20) s.push(voice(), t);
    for (let t = 600; t < 1600; t += 20) {
      s.push(mumble(), t); // keeps talking quietly for 1 s
      s.tick(t);
    }
    expect(ends).toHaveLength(0);
    s.tick(2100);
    expect(ends[0]!.durationMs).toBe(1600);
  });

  it('sound below the quiet floor never starts, however long it lasts', () => {
    const { s, starts } = setup(opts());
    for (let t = 0; t < 5000; t += 20) {
      s.push(faint(), t);
      s.tick(t);
    }
    expect(starts).toHaveLength(0);
  });
});

describe('quiet verdict', () => {
  const voice = () => packet(3277); // -20 dB
  const loudVoice = () => packet(10362); // -10 dB
  const mumble = () => packet(1036); // -30 dB
  const opts = (): SegmenterOptions => ({ endSilenceMs: 500, maxMs: 30_000, minVolumeDb: () => -20, quietMinDb: () => -35, quietSustainMs: 2500 });
  const utter = (parts: [() => Float32Array, number][]) => {
    const { s, ends } = setup(opts());
    let t = 0;
    for (const [p, ms] of parts) for (let i = 0; i < ms / 20; i++) s.push(p(), (t += 20));
    s.tick(t + 600);
    return { u: ends[0], loud: ends[0] ? judgeLoudness(ends[0]) : null };
  };

  it('normal voice: not quiet', () => {
    expect(utter([[loudVoice, 1000]]).loud).toEqual({ quiet: false, reason: null });
  });

  it('quiet for 2.5 s or more: quiet', () => {
    expect(utter([[mumble, 3000]]).loud).toEqual({ quiet: true, reason: 'quiet_start' });
  });

  it('quiet for less than 2.5 s: not heard', () => {
    expect(utter([[mumble, 2000]]).u).toBeUndefined();
  });

  it('normal start, mostly quiet: not quiet (the mean is not used)', () => {
    const r = utter([[voice, 200], [mumble, 1800]]);
    expect(r.u!.avgDb).toBeLessThan(-20); // the mean is below the normal floor, but
    expect(r.loud).toEqual({ quiet: false, reason: null });
  });

  it('quiet start, then said again in normal voice: not quiet', () => {
    expect(utter([[mumble, 300], [loudVoice, 1500]]).loud).toEqual({ quiet: false, reason: null });
  });
});

describe('pauses before the end is final', () => {
  it('reports once after pauseMs of silence, and reports a resume when speech continues', () => {
    const { s, ends } = setup({ endSilenceMs: 500, maxMs: 30_000, pauseMs: 200 });
    const pauses: number[] = [];
    let resumes = 0;
    s.onPause = (samples) => pauses.push(samples.length);
    s.onResume = () => resumes++;
    for (let t = 1000; t < 1500; t += 20) s.push(packet(1000), t);
    s.tick(1600); // 120 ms after the last audio (1480)
    expect(pauses).toEqual([]);
    s.tick(1700);
    s.tick(1720);
    expect(pauses).toEqual([500 * 16]); // the 500 ms so far, reported once
    s.push(packet(1000), 1750); // kept talking
    expect(resumes).toBe(1);
    s.tick(2000);
    expect(pauses).toHaveLength(2);
    s.tick(2300);
    expect(ends).toHaveLength(1);
    expect(s.lastAudibleAt).toBe(1750);
  });

  it('never reports without pauseMs', () => {
    const { s } = setup();
    let n = 0;
    s.onPause = () => n++;
    s.push(packet(1000), 1000);
    s.tick(1300);
    expect(n).toBe(0);
  });
});

describe('audio from an offset', () => {
  it('returns maxMs of audio starting at fromMs', () => {
    const { s } = setup();
    for (let i = 0; i < 10; i++) s.push(packet(1000 * (i + 1)), 1000 + i * 20); // a different level every 20 ms
    const all = s.snapshot();
    expect(all.length).toBe(3200);
    const mid = s.snapshot(40, 60); // 40 ms from the 60 ms mark
    expect(mid.length).toBe(640);
    expect(mid[0]).toBeCloseTo(all[960]!, 6);
    expect(mid[639]).toBeCloseTo(all[1599]!, 6);
    expect(s.snapshot(undefined, 180).length).toBe(320);
    expect(s.snapshot(undefined, 999).length).toBe(0);
  });
});

describe('holding the end after end-of-turn detection (2026-11-21)', () => {
  it('holdEnd delays the end for the current gap only, and resets when voice arrives', () => {
    const { s, ends } = setup();
    for (let t = 0; t < 1000; t += 20) s.push(packet(8000), t);
    s.holdEnd(1500); // "more is coming"
    s.tick(1480 + 20); // 520 ms after the last voice (980): would normally end
    expect(ends).toHaveLength(0);
    s.push(packet(8000), 1600); // kept talking
    s.tick(2120); // 520 ms after the last voice (1600): the hold was for the previous gap only
    expect(ends).toHaveLength(1);
  });
  it('ends once the held time has passed', () => {
    const { s, ends } = setup();
    for (let t = 0; t < 1000; t += 20) s.push(packet(8000), t);
    s.holdEnd(1500);
    s.tick(2400);
    expect(ends).toHaveLength(0);
    s.tick(2490);
    expect(ends).toHaveLength(1);
  });
});
