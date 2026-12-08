import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type NimbiModule, type SttOutcome, type SttService, type TurnService } from '@arklight/nimbi-kernel';
import { describe, expect, it } from 'vitest';
import { HearingModule } from '../src/index.ts';

/** 20 ms of 16 kHz mono at one 16-bit level. 3000 is about -21 dB, above the default floor. */
const packet = (level = 3000) => new Float32Array(320).fill(level / 32768);
const flush = () => new Promise((r) => setImmediate(r));

function provider<K extends 'stt' | 'turn'>(name: K, impl: K extends 'stt' ? SttService : TurnService): NimbiModule {
  return { id: name, provides: [name], start: async (ctx) => ctx.services.provide(name, impl as never), stop: async () => {} };
}

function setup(config: Record<string, unknown> = {}, turn?: TurnService, dataRoot = mkdtempSync(join(tmpdir(), 'hearing-'))) {
  let t = 0;
  const calls: string[] = [];
  const say = (stage: string, s: Float32Array): SttOutcome => ({ text: `${stage} ${Math.round((s.length / 16000) * 1000)}ms`, ms: 5, ...(stage === 'quick' ? { event: 'Speech', emotion: 'HAPPY' } : {}) });
  const stt: SttService = {
    busy: false,
    partial: async (s) => (calls.push(`partial ${s.length}`), say('quick', s)),
    final: async (s) => (calls.push(`final ${s.length}`), say('accurate', s)),
  };
  const hearing = new HearingModule({ now: () => t, timer: false });
  const k = new Kernel({ config: { hearing: config }, dataRoot });
  k.add(hearing, provider('stt', stt));
  if (turn) k.add(provider('turn', turn));
  const events: [string, unknown][] = [];
  for (const name of ['hear.start', 'hear.partial', 'hear.early', 'hear.early-dropped', 'hear.stop', 'hear.end', 'hear.failed', 'hear.other-start', 'hear.other'] as const) {
    k.bus.on(name, (p) => {
      events.push([name, p]);
    });
  }
  /** Speaks for ms (one packet per 20 ms, ticking along), or stays silent for ms. */
  const speak = (ms: number) => {
    for (const end = t + ms; t < end; t += 20) {
      k.bus.emit('voice.audio', { samples: packet(), at: t });
      hearing.tick();
    }
  };
  const silent = (ms: number) => {
    for (const end = t + ms; t < end; t += 20) hearing.tick();
  };
  const names = () => events.map(([n]) => n);
  return { k, hearing, speak, silent, events, names, calls, now: () => t };
}

describe('hearing', () => {
  it('without speech recognition there is no hearing, and the core still starts', async () => {
    const k = new Kernel({ config: {}, dataRoot: mkdtempSync(join(tmpdir(), 'hearing-')) });
    k.add(new HearingModule({ timer: false }));
    await k.start();
    expect(k.services.has('hearing')).toBe(false);
    expect(k.status()).toEqual([{ id: 'hearing', state: 'running' }]);
    expect(k.logs.recent().some((r) => r.msg.startsWith('hearing is off'))).toBe(true);
    await k.stop();
  });

  it('others: each person cut on their own and written down quickly, apart from the owner', async () => {
    const h = setup({ earlyReplyMs: 0 });
    await h.k.start();
    const svc = h.k.services.get('hearing');
    let t = 0;
    for (; t < 600; t += 20) {
      h.k.bus.emit('voice.other', { userId: 'u2', name: 'たなか', samples: packet(), at: t });
      h.hearing.tick();
    }
    expect(svc.othersSpeaking).toEqual(['u2']);
    expect(svc.speaking).toBe(false); // not the owner
    h.silent(1400);
    await flush();
    expect(h.names()).toEqual(['hear.other-start', 'hear.other']);
    expect(h.events[1]![1]).toMatchObject({ userId: 'u2', name: 'たなか', text: 'quick 600ms', durationMs: 600 });
    expect(svc.othersSpeaking).toEqual([]);
    expect(h.calls.every((c) => c.startsWith('partial'))).toBe(true);
    await h.k.stop();
  });

  it('cuts an utterance and gives the quick transcript; the accurate one on request', async () => {
    const h = setup({ earlyReplyMs: 0 });
    await h.k.start();
    h.speak(1000);
    expect(h.k.services.get('hearing').speaking).toBe(true);
    h.silent(600);
    await flush();
    expect(h.names()).toEqual(['hear.start', 'hear.stop', 'hear.end']);
    const end = h.events[2]![1] as { id: number; quick: SttOutcome; fromEarly: boolean; tags: unknown; durationMs: number };
    expect(end).toMatchObject({ quick: { text: 'quick 1000ms' }, fromEarly: false, tags: { event: 'Speech', emotion: 'HAPPY' }, durationMs: 1000 });
    expect((await h.k.services.get('hearing').accurate(end.id)).text).toBe('accurate 1000ms');
    await expect(h.k.services.get('hearing').accurate(end.id + 1)).rejects.toThrow('no longer kept');
    await h.k.stop();
  });

  it('makes the early transcript at a short gap and uses it when no voice follows', async () => {
    const h = setup();
    await h.k.start();
    h.speak(800);
    h.silent(220); // past the 200 ms gap: the early transcript of the 800 ms so far
    await flush();
    expect(h.events.at(-1)).toEqual(['hear.early', { text: 'accurate 800ms', durationMs: 800, emotion: 'HAPPY', event: 'Speech' }]);
    h.silent(400);
    await flush();
    const end = h.events.at(-1)![1] as { id: number; quick: SttOutcome; fromEarly: boolean; tags: unknown };
    expect(end).toMatchObject({ quick: { text: 'accurate 800ms' }, fromEarly: true, tags: { event: 'Speech' } });
    const before = h.calls.length;
    expect((await h.k.services.get('hearing').accurate(end.id)).text).toBe('accurate 800ms');
    expect(h.calls.length).toBe(before); // not recognized again
    await h.k.stop();
  });

  it('drops the early transcript when the voice comes back', async () => {
    const h = setup();
    await h.k.start();
    h.speak(600);
    h.silent(220);
    await flush();
    h.speak(400);
    expect(h.names()).toEqual(['hear.start', 'hear.early', 'hear.early-dropped']);
    h.silent(220); // a new gap: a new early transcript
    await flush();
    h.speak(200); // and voice again
    // the last gap starts a third early transcript, of the whole utterance; the end comes before it is
    // announced (no await in between), and the end still uses it
    h.silent(600);
    await flush();
    expect(h.names().slice(3)).toEqual(['hear.early', 'hear.early-dropped', 'hear.stop', 'hear.end']);
    expect(h.events.at(-1)![1]).toMatchObject({ fromEarly: true, quick: { text: 'accurate 1200ms' } });
    await h.k.stop();
  });

  it('while watched, makes quick transcripts every 200 ms after 300 ms, and repeats the last when audio stops growing', async () => {
    const h = setup({ earlyReplyMs: 0, endSilenceMs: 1000 });
    const ticks: (number | null)[] = [];
    h.k.bus.on('hear.tick', ({ watchedMs }) => {
      ticks.push(watchedMs);
    });
    h.k.bus.on('hear.start', () => h.k.services.get('hearing').watch(0));
    await h.k.start();
    h.speak(700);
    await flush();
    const partials = () => h.events.filter(([n]) => n === 'hear.partial').map(([, p]) => p as { text: string; audioMs: number; again: boolean });
    expect(partials().map((p) => [p.text, p.audioMs])).toEqual([['quick 300ms', 300], ['quick 500ms', 500], ['quick 700ms', 700]]);
    expect(ticks.slice(0, 2)).toEqual([20, 40]);
    h.silent(400); // no new audio: the last text again, with the time so far
    expect(partials().slice(3).map((p) => [p.text, p.audioMs, p.again])).toEqual([['quick 700ms', 700, true], ['quick 700ms', 700, true]]);
    h.k.services.get('hearing').unwatch();
    const n = partials().length;
    h.silent(400);
    expect(partials().length).toBe(n);
    await h.k.stop();
  });

  it('waits longer for the end when end-of-turn detection says more is coming', async () => {
    const p = { value: 0.2 };
    const h = setup({ earlyReplyMs: 0 }, { complete: async () => p.value });
    await h.k.start();
    h.speak(600);
    h.silent(220);
    await flush();
    h.silent(1000); // past the usual 500 ms: still going
    expect(h.names()).toEqual(['hear.start']);
    h.silent(400); // 1500 ms after the voice
    await flush();
    expect(h.names()).toEqual(['hear.start', 'hear.stop', 'hear.end']);
    expect(h.k.logs.recent().some((r) => r.msg.startsWith('  more is coming (end-of-turn 0.20'))).toBe(true);
    await h.k.stop();
  });

  it('the vol command shows and sets the floors', async () => {
    const h = setup();
    await h.k.start();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    const owner = { permissions: new Set(['observe', 'control'] as const) };
    expect(await h.k.commands.exec('vol -20 -35', owner, io)).toBe(0);
    expect(await h.k.commands.exec('vol 5', owner, io)).toBe(1);
    expect(out).toEqual(['owner: voice floor -20 dB, quiet floor -35 dB (fixed)', 'ERR vol: wants dB from -100 to 0, got "5"']);
    expect(h.k.services.get('hearing').levels).toEqual({ minVolumeDb: -20, quietMinDb: -35 });
    out.length = 0;
    expect(await h.k.commands.exec('vol auto', owner, io)).toBe(0);
    expect(out[0]).toBe('owner: voice floor -20 dB, quiet floor -35 dB (the base until 10 s of their voice is heard (0 s so far))');
    await h.k.stop();
  });

  it('a quiet speaker: after enough of their voice the floor follows it down, so their quiet voice still counts', async () => {
    const h = setup({ earlyReplyMs: 0, adapt: { afterMs: 2000, windowMs: 4000 } });
    await h.k.start();
    // 600 is about -35 dB: under the base floor (-26), so at first only the quiet-voice path could start it
    for (let i = 0; i < 120; i++) h.k.bus.emit('voice.audio', { samples: packet(600), at: 0 }); // 2.4 s of their voice
    const out: string[] = [];
    await h.k.commands.exec('vol', { permissions: new Set(['observe', 'control'] as const) }, { out: (l) => out.push(l), err: () => {} });
    // median -35, less 8 = -43, kept at the lowest -40; the quiet floor 12 below
    expect(out[0]).toBe('owner: voice floor -40 dB, quiet floor -52 dB (following their voice, median -35 dB)');
    await h.k.stop();
  });

  it("keeps the owner's median for the next run, so a restart does not put the floor back to the base", async () => {
    const root = mkdtempSync(join(tmpdir(), 'hearing-'));
    const cfg = { earlyReplyMs: 0, adapt: { afterMs: 2000, windowMs: 4000 } };
    const vol = async (k: Kernel) => {
      const out: string[] = [];
      await k.commands.exec('vol', { permissions: new Set(['observe', 'control'] as const) }, { out: (l) => out.push(l), err: () => {} });
      return out[0];
    };
    const first = setup(cfg, undefined, root);
    await first.k.start();
    for (let i = 0; i < 120; i++) first.k.bus.emit('voice.audio', { samples: packet(600), at: 0 }); // about -35 dB
    await first.k.stop();
    // the next run: the floor from the kept median at once, until enough is heard again
    const next = setup(cfg, undefined, root);
    await next.k.start();
    expect(await vol(next.k)).toBe('owner: voice floor -40 dB, quiet floor -52 dB (following their voice, median -35 dB kept from the last run until 2 s of their voice is heard (0 s so far))');
    for (let i = 0; i < 120; i++) next.k.bus.emit('voice.audio', { samples: packet(3000), at: 0 }); // about -21 dB, louder now
    expect(await vol(next.k)).toBe('owner: voice floor -29 dB, quiet floor -41 dB (following their voice, median -21 dB)');
    await next.k.stop();
    // nothing kept yet: the base
    const fresh = setup(cfg);
    await fresh.k.start();
    expect(await vol(fresh.k)).toMatch(/voice floor -26 dB.*the base until/);
    await fresh.k.stop();
  });

  it('a share above the median: quieter sound between their words does not pull the floor down', async () => {
    const h = setup({ earlyReplyMs: 0, adapt: { afterMs: 2000, windowMs: 4000, share: 0.8 } });
    await h.k.start();
    // 1.6 s of the room (about -50 dB) and 0.8 s of voice (about -21 dB): the median is the room
    for (let i = 0; i < 80; i++) h.k.bus.emit('voice.audio', { samples: packet(100), at: 0 });
    for (let i = 0; i < 40; i++) h.k.bus.emit('voice.audio', { samples: packet(3000), at: 0 });
    const out: string[] = [];
    await h.k.commands.exec('vol', { permissions: new Set(['observe', 'control'] as const) }, { out: (l) => out.push(l), err: () => {} });
    expect(out[0]).toBe('owner: voice floor -29 dB, quiet floor -41 dB (following their voice, 80% level -21 dB)');
    expect(out[1]).toBe("owner's levels in this run: 10% -50 dB, 50% -50 dB, 90% -21 dB (2 s heard)");
    await h.k.stop();
  });

  it('senses the room from sound: who talks, how often, two at once', async () => {
    const h = setup({ earlyReplyMs: 0 });
    await h.k.start();
    const svc = h.k.services.get('hearing');
    for (let i = 0; i < 50; i++) {
      h.k.bus.emit('voice.other', { userId: 'u2', name: 'たなか', samples: packet(), at: h.now() });
      h.speak(20); // the owner at the same time
    }
    const r = svc.room();
    expect(r).toMatchObject({ talking: 2, speakers: 2 });
    expect(r.overlap).toBeGreaterThan(0.02);
    expect(r.loudDb).toBeGreaterThan(-30);
    h.silent(60_000);
    expect(svc.room()).toMatchObject({ talking: 0, speakers: 0 });
    expect(svc.room().busy).toBeLessThan(0.2);
    await h.k.stop();
  });
});
