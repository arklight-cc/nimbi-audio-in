import { parseSection, z, type HeardUtterance, type HearingService, type ModuleContext, type NimbiModule, type SttOutcome, type SttService, type TurnService } from '@arklight/nimbi-kernel';
import { LevelTracker, RoomSense } from './levels.ts';
import { IN_RATE, UtteranceSegmenter, type Utterance } from './segmenter.ts';

export const hearingConfigSchema = z
  .object({
    /** A gap in the voice this long ends the utterance. */
    endSilenceMs: z.number().int().positive().default(500),
    /** A gap this long makes the early transcript, so a reply can start before the end is decided (0: never). */
    earlyReplyMs: z.number().int().nonnegative().default(200),
    /**
     * End-of-turn detection (Smart Turn, 2026-11-21). At a gap, how likely the speaker has finished (0 to 1);
     * below turnThreshold ("more is coming") the gap that ends the utterance grows to turnHoldMs.
     * Off when there is no `turn` service.
     */
    turnDetect: z.boolean().default(true),
    turnThreshold: z.number().min(0).max(1).default(0.5),
    turnHoldMs: z.number().int().positive().default(1500),
    /**
     * Loudness floor for voice (dB; 0 is the maximum). Quieter sound is ignored. Raise it (e.g. -40 to -20)
     * when noise or breath starts utterances; lower it when quiet voice is missed.
     */
    minVolumeDb: z.number().min(-100).max(0).default(-26),
    /**
     * Floor for quiet voice (dB). Sound above it for quietSustainMs counts as mumbling and starts an utterance
     * back where it began. While speaking, the voice continues until it drops below this (fading endings stay).
     */
    quietMinDb: z.number().min(-100).max(0).default(-38),
    quietSustainMs: z.number().int().positive().default(2500),
    /** Longest utterance; cut there. */
    maxMs: z.number().int().positive().default(30_000),
    /** While watching: how often to make a quick transcript, how much audio it covers at most, and from when. */
    partialEveryMs: z.number().int().positive().default(200),
    partialUntilMs: z.number().int().positive().default(3000),
    partialFromMs: z.number().int().nonnegative().default(300),
    /**
     * Others in the call (voice.other): each person's voice cut into utterances of its own and written down
     * with the quick stage only (hear.other). No early transcript, no end-of-turn detection.
     */
    others: z.boolean().default(true),
    /** A gap this long ends someone else's utterance. */
    othersEndSilenceMs: z.number().int().positive().default(700),
    /**
     * Floors per person that follow their voice: the median of their last windowMs of audio less marginDb, within
     * minDb..maxDb (the quiet floor keeps its distance below). Used once afterMs of their audio was heard.
     */
    adapt: z
      .object({
        on: z.boolean().default(true),
        marginDb: z.number().positive().default(8),
        /** Which share of their levels stands for their voice: 0.5 the median; higher when quieter sound comes too. */
        share: z.number().min(0).max(1).default(0.5),
        minDb: z.number().min(-100).max(0).default(-40),
        maxDb: z.number().min(-100).max(0).default(-18),
        windowMs: z.number().int().positive().default(60_000),
        afterMs: z.number().int().nonnegative().default(10_000),
      })
      .strict()
      .default({}),
  })
  .strict();
export type HearingConfig = z.output<typeof hearingConfigSchema>;

type Early = {
  lastAudibleAt: number;
  result: Promise<SttOutcome>;
  tags: Promise<SttOutcome>;
  /** hear.early was sent for it. */
  sent: boolean;
};

/**
 * The ears: the owner's voice (voice.audio) cut into utterances and written down. It judges nothing about
 * meaning; the character decides what an utterance is and what to do.
 *
 * Flow: audio arrives -> segmenter finds the start and end -> at a short gap, end-of-turn detection and the
 * early transcript -> at the end, the quick transcript (hear.end) and, when asked, the accurate one.
 * While watched, a quick transcript of the audio so far every partialEveryMs (hear.partial).
 */
/** Speech recognition that hears nothing: what hearing uses when no module provides stt. */
const DEAF: SttService = {
  busy: false,
  partial: async () => ({ text: '', ms: 0 }),
  final: async () => ({ text: '', ms: 0 }),
};

export class HearingModule implements NimbiModule {
  readonly id = 'hearing';
  readonly configSection = 'hearing';
  readonly provides = ['hearing'];
  readonly needs = [];
  // speech recognition when there is one: without it (no model set, as in a new character) she hears nothing,
  // and everything else still runs (a character to text with)
  readonly wants = ['stt', 'turn'];
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickFn: (() => void) | null = null;
  private keepFn: (() => void) | null = null;
  private readonly now: () => number;
  private readonly ownTimer: boolean;

  /** Tests pass a clock and drive tick() themselves (timer: false). */
  constructor(opts: { now?: () => number; timer?: boolean } = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.ownTimer = opts.timer ?? true;
  }

  /** One step of the 20 ms loop (the module runs it itself unless constructed with timer: false). */
  tick(): void {
    this.tickFn?.();
  }

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(hearingConfigSchema, ctx.config, 'hearing');
    const stt: SttService = ctx.services.has('stt') ? ctx.services.get('stt') : DEAF;
    if (stt === DEAF) ctx.log.warn('hearing is off: no speech recognition (set stt in the config)');
    const turn: TurnService | undefined = cfg.turnDetect && ctx.services.has('turn') ? ctx.services.get('turn') : undefined;
    const levels = { minVolumeDb: cfg.minVolumeDb, quietMinDb: cfg.quietMinDb };
    // floors per person that follow the median of their voice (2026-11-25, the owner); the vol command fixes the owner's
    const a = cfg.adapt;
    const adapt = { owner: a.on };
    const tracker = () => new LevelTracker({ marginDb: a.marginDb, minDb: a.minDb, maxDb: a.maxDb, windowMs: a.windowMs, afterMs: a.afterMs, share: a.share });
    const ownerLevel = tracker();
    // the owner's median from the last run, until enough of their voice is heard in this one (2026-12-06)
    const KEPT = 'ownerMedianDb';
    const keptDb = ctx.state.get<number>(KEPT);
    if (typeof keptDb === 'number' && Number.isFinite(keptDb) && keptDb <= 0 && keptDb >= -100) ownerLevel.kept = keptDb;
    let keptAt = 0;
    const keep = () => {
      const m = ownerLevel.heardMedian;
      if (m !== null) ctx.state.set(KEPT, Math.round(m * 10) / 10);
    };
    this.keepFn = keep;
    const ownerFloors = () => (adapt.owner ? ownerLevel.floors(levels) : { ...levels, adapted: false });
    const room = new RoomSense();
    const seg = new UtteranceSegmenter({
      endSilenceMs: cfg.endSilenceMs,
      maxMs: cfg.maxMs,
      minVolumeDb: () => ownerFloors().minVolumeDb,
      quietMinDb: () => ownerFloors().quietMinDb,
      quietSustainMs: cfg.quietSustainMs,
      pauseMs: cfg.earlyReplyMs || (turn ? 200 : 0),
    });
    const { bus, log } = ctx;
    const now = this.now;

    // ---- end-of-turn detection, and counting how often it was right (no audio is kept, 2026-11-21) ----
    // After a gap the speaker either went on (before the end, or within turnHoldMs after it) or finished.
    // "More is coming" and went on, or "finished" and finished, is right.
    const stats = { right: 0, total: 0 };
    let turnPending: { p: number; held: boolean } | null = null;
    let turnAfterEnd: { p: number; held: boolean; endAudioAt: number } | null = null;
    const outcome = (j: { p: number; held: boolean }, continued: boolean) => {
      const right = j.held === continued;
      stats.total++;
      if (right) stats.right++;
      log.info(`  -> ${continued ? 'went on' : 'finished'} (end-of-turn ${j.p.toFixed(2)} was ${right ? 'right' : 'wrong'}; ${stats.right}/${stats.total} so far)`);
    };
    const judgeTurn = (samples: Float32Array) => {
      if (!turn) return;
      const at = seg.lastAudibleAt;
      // the model was trained on voice followed by a short silence: add the gap so far (about 0.2 s)
      const withGap = new Float32Array(samples.length + 3200);
      withGap.set(samples);
      const t0 = now();
      void turn
        .complete(withGap)
        .then((p) => {
          if (!seg.speaking || seg.lastAudibleAt !== at) return; // already ended, or speaking again
          const ms = Math.round(now() - t0);
          turnPending = { p, held: p < cfg.turnThreshold };
          if (p < cfg.turnThreshold) {
            seg.holdEnd(cfg.turnHoldMs);
            log.info(`  more is coming (end-of-turn ${p.toFixed(2)}, ${ms}ms); waiting up to ${(cfg.turnHoldMs / 1000).toFixed(1)} s`);
          } else log.info(`  finished (end-of-turn ${p.toFixed(2)}, ${ms}ms)`);
        })
        .catch((e: unknown) => log.warn(`  end-of-turn detection failed: ${e instanceof Error ? e.message : String(e)}`));
    };

    // ---- the early transcript: made at a gap; when no voice follows, the utterance is the same audio ----
    let early: Early | null = null;
    const dropEarly = () => {
      if (early?.sent) bus.emit('hear.early-dropped', {});
      early = null;
    };
    seg.onPause = (samples) => {
      judgeTurn(samples);
      if (!cfg.earlyReplyMs) return;
      const e: Early = { lastAudibleAt: seg.lastAudibleAt, result: stt.final(samples), tags: stt.partial(samples), sent: false };
      e.result.catch(() => {});
      e.tags.catch(() => {});
      early = e;
      void e.result.then(async (r) => {
        if (early !== e || !r.text.trim()) return;
        // how the voice sounded (laughing, ...) comes from the fast stage, which returns right after
        const tags = await e.tags.catch(() => null);
        if (early !== e) return;
        e.sent = true;
        bus.emit('hear.early', { text: r.text, durationMs: (samples.length / IN_RATE) * 1000, emotion: tags?.emotion, event: tags?.event });
      }, () => {});
    };
    seg.onResume = () => {
      dropEarly();
      if (turnPending) outcome(turnPending, true);
      turnPending = null;
    };

    // ---- watching: quick transcripts of the audio so far ----
    let watchFrom: number | null = null;
    let lastPartialAt = 0;
    let lastPartialLen = -1;
    let lastPartialText = '';
    const watch = (fromMs = seg.elapsedAudioMs) => {
      watchFrom = fromMs;
      lastPartialAt = now();
      lastPartialLen = -1;
      lastPartialText = '';
    };

    seg.onStart = (at) => {
      // the last end-of-turn verdict: speaking again right after the end counts as going on
      if (turnAfterEnd) outcome(turnAfterEnd, at - turnAfterEnd.endAudioAt < cfg.turnHoldMs);
      turnAfterEnd = null;
      watchFrom = null;
      bus.emit('hear.start', { at });
    };

    let nextId = 1;
    let last: { id: number; u: Utterance; early: Promise<SttOutcome> | null } | null = null;
    seg.onEnd = (u) => {
      if (turnPending) turnAfterEnd = { ...turnPending, endAudioAt: u.lastAudioAt };
      turnPending = null;
      watchFrom = null;
      // no voice after the gap: the early transcript is of the same audio
      const spec = early && early.lastAudibleAt === u.lastAudioAt ? early : null;
      if (!spec) dropEarly();
      early = null;
      const id = nextId++;
      last = { id, u, early: spec?.result ?? null };
      bus.emit('hear.stop', { id, at: now(), voiceEndedAt: u.lastAudioAt });
      void (async () => {
        try {
          const specResult = spec ? await spec.result.catch(() => null) : null;
          const quick = specResult ?? (await stt.partial(u.samples));
          // the accurate stage tells nothing about the voice; then use the fast stage run at the gap
          const tags = quick.event !== undefined || quick.emotion !== undefined ? quick : spec ? await spec.tags.catch(() => null) : null;
          const heard: HeardUtterance = {
            id,
            quick,
            fromEarly: specResult !== null,
            tags: tags ? { emotion: tags.emotion, event: tags.event } : null,
            durationMs: u.durationMs,
            voicedMs: u.voicedMs,
            avgDb: u.avgDb,
            peakDb: u.peakDb,
            quiet: u.quiet,
          };
          lastVoice = { avgDb: u.avgDb, peakDb: u.peakDb, voicedMs: u.voicedMs, quiet: u.quiet, text: quick.text };
          bus.emit('hear.end', heard);
        } catch (e) {
          bus.emit('hear.failed', { id, message: e instanceof Error ? e.message : String(e), durationMs: u.durationMs });
        }
      })();
    };
    let lastVoice: { avgDb: number; peakDb: number; voicedMs: number; quiet: boolean; text: string } | null = null;

    const tick = () => {
      const t = now();
      seg.tick(t);
      if (!seg.speaking) return;
      bus.emit('hear.tick', { at: t, elapsedAudioMs: seg.elapsedAudioMs, watchedMs: watchFrom === null ? null : seg.elapsedAudioMs - watchFrom });
      if (watchFrom === null) return;
      const elapsed = seg.elapsedAudioMs - watchFrom;
      if (t - lastPartialAt < cfg.partialEveryMs || elapsed < cfg.partialFromMs || stt.busy) return;
      lastPartialAt = t;
      const audio = seg.snapshot(cfg.partialUntilMs, watchFrom);
      if (audio.length === lastPartialLen) {
        // no new audio (just after the voice stopped): the same text again, so a pending stop word can settle
        bus.emit('hear.partial', { text: lastPartialText, audioMs: elapsed, ms: 0, at: t, again: true });
        return;
      }
      lastPartialLen = audio.length;
      const audioMs = (audio.length / IN_RATE) * 1000;
      void stt.partial(audio).then(
        (r) => {
          lastPartialText = r.text;
          bus.emit('hear.partial', { text: r.text, audioMs, ms: r.ms, at: now(), again: false });
        },
        () => {},
      );
    };

    bus.on('voice.audio', ({ samples, at }) => {
      room.heard('owner', ownerLevel.push(samples), now());
      // kept at most once a minute while they talk, and when the module stops
      if (now() - keptAt >= 60_000 && ownerLevel.heardMedian !== null) {
        keptAt = now();
        keep();
      }
      seg.push(samples, at);
    });

    // ---- others in the call: one segmenter each, the quick transcript only (2026-11-25) ----
    const others = new Map<string, { seg: UtteranceSegmenter; name: string; lastAt: number; level: LevelTracker }>();
    const otherOf = (userId: string, name: string) => {
      let o = others.get(userId);
      if (!o) {
        const level = tracker();
        const floors = () => (a.on ? level.floors(levels) : levels);
        const s = new UtteranceSegmenter({ endSilenceMs: cfg.othersEndSilenceMs, maxMs: cfg.maxMs, minVolumeDb: () => floors().minVolumeDb, quietMinDb: () => floors().quietMinDb, quietSustainMs: cfg.quietSustainMs });
        const entry = { seg: s, name, lastAt: now(), level };
        s.onStart = (at) => bus.emit('hear.other-start', { userId, name: entry.name, at });
        s.onEnd = (u) => {
          void stt.partial(u.samples).then(
            (r) => {
              // no words and no sound worth telling (a cough, laughter): nothing
              if (!r.text.trim() && (!r.event || r.event === 'Speech' || r.event === 'Unknown')) return;
              bus.emit('hear.other', {
                userId,
                name: entry.name,
                text: r.text,
                durationMs: u.durationMs,
                voicedMs: u.voicedMs,
                avgDb: u.avgDb,
                peakDb: u.peakDb,
                tags: r.emotion !== undefined || r.event !== undefined ? { emotion: r.emotion, event: r.event } : null,
              });
            },
            (e: unknown) => log.warn(`  could not write down ${entry.name}: ${e instanceof Error ? e.message : String(e)}`),
          );
        };
        o = entry;
        others.set(userId, o);
      }
      o.name = name;
      o.lastAt = now();
      return o;
    };
    if (cfg.others)
      bus.on('voice.other', ({ userId, name, samples, at }) => {
        const o = otherOf(userId, name);
        room.heard(userId, o.level.push(samples), now());
        o.seg.push(samples, at);
      });
    const tickAll = () => {
      tick();
      const t = now();
      let talking = seg.speaking ? 1 : 0;
      for (const [id, o] of others) {
        o.seg.tick(t);
        if (o.seg.speaking) talking++;
        // someone quiet for ten minutes: let go of their segmenter (made again when they speak)
        else if (t - o.lastAt > 600_000) others.delete(id);
      }
      room.tick(talking, t);
    };
    this.tickFn = tickAll;
    if (this.ownTimer) {
      this.timer = setInterval(tickAll, 20);
      this.timer.unref();
    }

    const service: HearingService = {
      get speaking() {
        return seg.speaking;
      },
      get elapsedAudioMs() {
        return seg.elapsedAudioMs;
      },
      watch,
      unwatch: () => {
        watchFrom = null;
      },
      accurate: (id) => {
        if (!last || last.id !== id) return Promise.reject(new Error(`utterance ${id} is no longer kept`));
        return last.early ? last.early.catch(() => stt.final(last!.u.samples)) : stt.final(last.u.samples);
      },
      levels,
      get othersSpeaking() {
        return [...others].filter(([, o]) => o.seg.speaking).map(([id]) => id);
      },
      room: () => room.read(now()),
    };
    ctx.services.provide('hearing', service);

    const floorLine = (name: string, l: LevelTracker, follows: boolean) => {
      const f = follows ? l.floors(levels) : { ...levels, adapted: false };
      const how = f.adapted ? `following their voice, ${a.share === 0.5 ? 'median' : `${Math.round(a.share * 100)}% level`} ${l.median!.toFixed(0)} dB${l.fromKept ? ` kept from the last run until ${Math.round(a.afterMs / 1000)} s of their voice is heard (${Math.round(l.heardMs / 1000)} s so far)` : ''}` : follows ? `the base until ${Math.round(a.afterMs / 1000)} s of their voice is heard (${Math.round(l.heardMs / 1000)} s so far)` : 'fixed';
      return `${name}: voice floor ${f.minVolumeDb.toFixed(0)} dB, quiet floor ${f.quietMinDb.toFixed(0)} dB (${how})`;
    };
    ctx.commands.register({
      name: 'vol',
      summary: 'show or set the loudness floors for voice',
      usage: 'vol [dB [quiet dB] | auto]',
      description:
        'Without arguments: the floors (each person\'s, following their voice) and the loudness of the last utterance.\nvol -20 -35 fixes the owner\'s voice floor and quiet-voice floor (dB, 0 is the maximum); vol auto lets them follow the voice again.',
      permission: 'control',
      run: ({ args, out }) => {
        if (args[0] === 'auto') {
          adapt.owner = a.on;
          if (!a.on) out('following the voice is off in the config ([hearing.adapt] on)');
        } else if (args.length > 0) {
          adapt.owner = false;
          const [v, q] = args.map(Number);
          const ok = (x: number | undefined) => x !== undefined && Number.isFinite(x) && x <= 0 && x >= -100;
          if (!ok(v) || (args.length > 1 && !ok(q))) throw new Error(`wants dB from -100 to 0, got "${args.join(' ')}"`);
          levels.minVolumeDb = v!;
          if (args.length > 1) levels.quietMinDb = q!;
          if (levels.quietMinDb > levels.minVolumeDb) levels.quietMinDb = levels.minVolumeDb;
        }
        out(floorLine('owner', ownerLevel, adapt.owner));
        const sp = ownerLevel.spread();
        if (args.length === 0 && sp) out(`owner's levels in this run: 10% ${sp.p10.toFixed(0)} dB, 50% ${sp.p50.toFixed(0)} dB, 90% ${sp.p90.toFixed(0)} dB (${Math.round(ownerLevel.heardMs / 1000)} s heard)`);
        for (const o of others.values()) out(floorLine(o.name, o.level, a.on));
        if (args.length === 0 && lastVoice) {
          const l = lastVoice;
          out(`last utterance: mean ${l.avgDb.toFixed(0)} dB, peak ${l.peakDb.toFixed(0)} dB, voiced ${Math.round(l.voicedMs)}ms${l.quiet ? ' (quiet)' : ''} "${l.text}"`);
        }
      },
    });
    ctx.commands.register({
      name: 'room',
      summary: 'show how busy the call sounds',
      usage: 'room',
      description: 'From sound only: how many talk now, spoke in the last minute, how much of the last half minute someone talked and two or more at once, and how loud it is.',
      permission: 'observe',
      run: ({ out }) => {
        const r = room.read(now());
        out(`talking now ${r.talking}, spoke in the last minute ${r.speakers}, someone talking ${Math.round(r.busy * 100)}%, two or more at once ${Math.round(r.overlap * 100)}%, loudness ${r.loudDb.toFixed(0)} dB`);
      },
    });
    log.info(`hearing: end after ${cfg.endSilenceMs}ms${turn ? ', with end-of-turn detection' : ''}${cfg.earlyReplyMs ? `, early transcript after ${cfg.earlyReplyMs}ms` : ''}`);
  }

  async stop(): Promise<void> {
    this.keepFn?.();
    this.keepFn = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.tickFn = null;
  }
}
