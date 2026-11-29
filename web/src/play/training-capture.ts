import { Duration, Effect, Result, Schema } from 'effect';
import {
  decodeTrainingChunkAck,
  decodeTrainingSegmentAck,
  type TrainingOwnerFrame,
  type TrainingOwnerChunkPayload,
  type TrainingReplayEngine,
  type TrainingTimingChunkPayload,
  type TrainingSegmentPayload,
  type TrainingCutPayload,
  type TrainingTimingEvent,
  type TrainingChunkBounds,
} from '../protocol.gen.ts';
import type { RbCheckOutcome } from '../rb-check-book.ts';
import { trainingSealedTag } from '../training-capture-rule.ts';
import type { WirePayload } from '../wire.ts';

export type TrainingAuthorization = { readonly receipt: string; readonly revision: number };
export type TrainingCaptureRequest =
  | TrainingOwnerChunkPayload
  | TrainingTimingChunkPayload
  | TrainingSegmentPayload
  | TrainingCutPayload;

type Socket = {
  readonly connected: boolean;
  timeout(ms: number): {
    readonly volatile: { emitWithAck(event: string, payload: TrainingCaptureRequest): Promise<WirePayload> };
  };
};
type Settings = {
  readonly socket: Socket;
  readonly matchId: string;
  readonly build: () => string;
  readonly engine: () => TrainingReplayEngine | undefined;
  readonly authorization: () => TrainingAuthorization | undefined;
  readonly epoch: () => string;
  readonly now: () => number;
  readonly checkHistory: number;
};

type TraceFrame = {
  readonly frame: number;
  readonly input: TrainingOwnerFrame;
  readonly timing: TrainingTimingEvent[];
};
type Checkpoint = { mask: number };
type Scope = {
  readonly identity: number;
  readonly delay: number;
  readonly peers: number;
  readonly start: number;
  readonly checks: Map<number, Checkpoint>;
};
type CapturedSegment = {
  readonly scope: Scope;
  readonly grant: TrainingAuthorization;
  readonly engine: TrainingReplayEngine | undefined;
  readonly checkpoints: number[];
  id?: string;
  timingMask: number;
  nextTag: number;
  sequence: number;
  pending: TraceFrame[];
  events: TrainingTimingEvent[];
};
type Upload = { readonly segment: CapturedSegment; readonly trace: TraceFrame[] };

const ACK_MS = 3500;
const FIRST_TIMING_PROBE_MS = 6000;
const MAX_TIMING_PROBE_MS = 60_000;
const MAX_PENDING = 1200;
const MAX_EVENTS_WITHOUT_ADVANCE = 400;
const MAX_UPLOADS = 8;
const MAX_SCOPE_LEDGER = 256;
const CUT_RETRY_MS = 2500;
const BooleanAck = Schema.decodeUnknownResult(Schema.Literal(true));

const peerBit = (slot: number) => 1 << slot;

export function createInputTrainingCapture(settings: Settings) {
  let scope: Scope | undefined;
  let live: CapturedSegment | undefined;
  let auth: TrainingAuthorization | undefined;
  let authored = new WeakSet<TrainingOwnerFrame>();
  let probeAfter = 0;
  let probeDelay = FIRST_TIMING_PROBE_MS;
  let ledger: CapturedSegment[] = [];
  const uploads: Upload[] = [];
  const cuts = new Map<string, TrainingCutPayload>();
  let cutRetryAfter = 0;
  let inFlight = false;

  const emit = (event: string, payload: TrainingCaptureRequest) =>
    Effect.tryPromise(() => {
      if (!settings.socket.connected) return Promise.reject(new Error('Input training socket is disconnected'));
      return settings.socket.timeout(ACK_MS).volatile.emitWithAck(event, payload);
    }).pipe(Effect.timeout(Duration.millis(ACK_MS)));

  const stillAuthorized = (grant = auth) => {
    const current = settings.authorization();
    return !!grant && current?.receipt === grant.receipt && current.revision === grant.revision;
  };

  const close = () => {
    if (!live) return;
    live.pending.length = 0;
    live.events.length = 0;
    live = undefined;
  };

  const pause = () => {
    if (!scope) return;
    close();
    scope = undefined;
    authored = new WeakSet();
    probeAfter = 0;
    probeDelay = FIRST_TIMING_PROBE_MS;
  };

  const clear = () => {
    pause();
    auth = undefined;
    uploads.length = 0;
  };

  const send = (
    segment: CapturedSegment,
    event: 'training-owner-chunk' | 'training-timing-chunk',
    payload: TrainingOwnerChunkPayload | TrainingTimingChunkPayload,
  ) =>
    Effect.gen(function* () {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!stillAuthorized(segment.grant) || cuts.has(payload.segment)) return;
        const result = yield* Effect.result(emit(event, payload));
        if (Result.isSuccess(result)) {
          const ack = decodeTrainingChunkAck(result.success);
          if (Result.isSuccess(ack) && ack.success.status !== 'retry') return;
        }
      }
    });

  const upload = ({ segment, trace }: Upload) =>
    Effect.gen(function* () {
      const id = segment.id;
      if (!id) return;
      for (let start = 0; start < trace.length; start += 600) {
        const rows = trace.slice(start, start + 600);
        const first = rows[0];
        const last = rows.at(-1);
        if (!first || !last) return;
        const bounds: TrainingChunkBounds = {
          segment: id,
          sequence: segment.sequence++,
          firstTag: first.frame,
          lastTag: last.frame,
        };
        yield* send(segment, 'training-owner-chunk', { ...bounds, frames: rows.map((row) => row.input) });
        if (!segment.engine) continue;
        const timing = rows.flatMap((row) => row.timing);
        for (let offset = 0; offset < timing.length;) {
          let end = Math.min(offset + 2400, timing.length);
          // Keep the native steps and feeds leading to each advance together.
          const boundary = timing[end]?.frame;
          while (end > offset && boundary !== undefined && timing[end - 1]?.frame === boundary) end--;
          const events = timing.slice(offset, end);
          const firstEvent = events[0];
          const lastEvent = events.at(-1);
          if (!firstEvent || !lastEvent) return;
          yield* send(segment, 'training-timing-chunk', {
            ...bounds,
            sequence: segment.sequence++,
            firstTag: firstEvent.frame,
            lastTag: lastEvent.frame,
            events,
            engine: segment.engine,
          });
          offset = end;
        }
      }
    });

  const pump = () => {
    if (inFlight || !settings.socket.connected) return;
    const cut = cuts.values().next().value;
    if (cut) {
      if (settings.now() < cutRetryAfter) return;
      inFlight = true;
      void Effect.runPromise(Effect.result(emit('training-cut', cut))).then((result) => {
        inFlight = false;
        if (Result.isSuccess(result) && Result.isSuccess(BooleanAck(result.success)) && cuts.get(cut.segment) === cut) {
          cuts.delete(cut.segment);
          pump();
        } else {
          cutRetryAfter = settings.now() + CUT_RETRY_MS;
        }
      });
      return;
    }
    if (!stillAuthorized()) return;
    const next = uploads[0];
    if (!next?.segment.id) return;
    uploads.shift();
    inFlight = true;
    void Effect.runPromise(upload(next)).finally(() => {
      inFlight = false;
      pump();
    });
  };

  const open = (current: Scope, frame: number) => {
    const grant = auth;
    const build = settings.build();
    if (!grant || ledger.length >= MAX_SCOPE_LEDGER || !/^[a-zA-Z0-9._-]{1,64}$/.test(build)) return;
    close();
    const segment: CapturedSegment = {
      scope: current,
      grant,
      engine: settings.engine(),
      checkpoints: [],
      timingMask: 0,
      nextTag: frame,
      sequence: 0,
      pending: [],
      events: [],
    };
    live = segment;
    probeAfter = settings.now() + probeDelay;
    probeDelay = Math.min(probeDelay * 2, MAX_TIMING_PROBE_MS);
    void Effect.runPromise(
      Effect.result(
        emit('training-segment', {
          ...grant,
          matchId: settings.matchId,
          epoch: settings.epoch(),
          firstTag: frame,
          build,
        }),
      ),
    ).then((result) => {
      if (live !== segment || !stillAuthorized()) return;
      const ack = Result.isSuccess(result) ? decodeTrainingSegmentAck(result.success) : undefined;
      if (!ack || !Result.isSuccess(ack)) {
        close();
        return;
      }
      segment.id = ack.success.segment;
      const timingMask = ack.success.timingSlots.reduce((mask, slot) => mask | peerBit(slot), 0);
      if (segment.engine && timingMask === current.peers) segment.timingMask = timingMask;
      ledger.push(segment);
      pump();
    });
  };

  const seal = (current: Scope, checkpoint: number, frame: number) => {
    const trusted = trainingSealedTag(checkpoint, current.delay);
    if (live?.id) {
      const firstUnverified = live.pending.findIndex((row) => row.frame > trusted);
      const count = firstUnverified < 0 ? live.pending.length : firstUnverified;
      if (count > 0) {
        const trace = live.pending.splice(0, count);
        live.checkpoints.push(trusted);
        if (uploads.length < MAX_UPLOADS) uploads.push({ segment: live, trace });
        pump();
      }
    }
    if (!live || (live.id && live.timingMask === 0 && settings.now() >= probeAfter)) open(current, frame);
  };

  const rewind = (frame: number) => {
    pause();
    for (const segment of ledger) {
      const id = segment.id;
      const limit = trainingSealedTag(frame, segment.scope.delay);
      if (!id || (segment.checkpoints.at(-1) ?? -1) <= limit) continue;
      const index = segment.checkpoints.findIndex((checkpoint) => checkpoint > limit);
      const trustedThrough = segment.checkpoints[index - 1] ?? -1;
      segment.checkpoints.length = Math.max(0, index);
      cuts.set(id, { segment: id, trustedThrough });
    }
    if (cuts.size > 0) {
      for (let i = uploads.length - 1; i >= 0; i--) {
        const id = uploads[i]?.segment.id;
        if (id && cuts.has(id)) uploads.splice(i, 1);
      }
      pump();
    }
  };

  const recordTiming = (
    segment: CapturedSegment,
    kind: 'feed' | 'replay' | 'hold',
    tag: number,
    slot: number | null,
    frameAdv?: number,
  ) => {
    if (segment.events.length >= MAX_EVENTS_WITHOUT_ADVANCE) {
      pause();
      return;
    }
    const event = { kind, frame: segment.nextTag, slot, tag };
    segment.events.push(frameAdv === undefined ? event : { ...event, frameAdv });
  };

  return {
    observe(identity: number, peers: number, frame: number, delay: number) {
      if (!stillAuthorized()) {
        clear();
        auth = settings.authorization();
      }
      if (cuts.size > 0) pump();
      if (!auth || !settings.socket.connected || peers === 0) {
        pause();
        return;
      }
      if (
        !scope ||
        scope.identity !== identity ||
        scope.delay !== delay ||
        scope.peers !== peers ||
        frame < scope.start
      ) {
        pause();
        scope = { identity, delay, peers, start: frame, checks: new Map() };
      }
      const oldest = scope.checks.keys().next().value;
      if (oldest !== undefined && frame - oldest > settings.checkHistory) pause();
    },

    file(checkpoint: number) {
      if (!scope || trainingSealedTag(checkpoint, scope.delay) < scope.start) return;
      if (!scope.checks.has(checkpoint)) scope.checks.set(checkpoint, { mask: 0 });
    },

    compare(outcome: RbCheckOutcome, nextFrame: number) {
      const current = scope;
      const check = current?.checks.get(outcome.frame);
      const bit = peerBit(outcome.slot);
      if (!current || !check || (current.peers & bit) === 0) return;
      if (outcome.kind === 'uncompared') {
        pause();
        return;
      }
      if (
        outcome.kind === 'mismatch' ||
        (outcome.local.game !== 0 && outcome.peer.game !== 0 && outcome.local.game !== outcome.peer.game)
      ) {
        rewind(outcome.frame);
        return;
      }
      check.mask |= bit;
      for (const [frame, pending] of current.checks) {
        if (pending.mask !== current.peers) break;
        current.checks.delete(frame);
        seal(current, frame, nextFrame);
      }
    },

    authored(input: TrainingOwnerFrame) {
      if (scope) authored.add(input);
      return input;
    },

    feed(slot: number, tag: number) {
      if (!live || (live.timingMask & peerBit(slot)) === 0) return;
      recordTiming(live, 'feed', tag, slot);
    },

    replay(frame: number, frameAdv: number) {
      if (live?.timingMask) recordTiming(live, 'replay', frame, null, Math.max(-1, frameAdv | 0));
    },

    hold(frameAdv: number) {
      if (live?.timingMask) recordTiming(live, 'hold', -1, null, Math.max(-1, frameAdv | 0));
    },

    advance(
      frame: number,
      applied: number,
      input: TrainingOwnerFrame | undefined,
      frameAdv: number,
      rollbackCount: (() => number) | undefined,
    ) {
      const segment = live;
      if (!segment) return;
      if (
        frame !== segment.nextTag ||
        applied !== frame - segment.scope.delay ||
        !input ||
        !authored.has(input) ||
        segment.pending.length >= MAX_PENDING
      ) {
        pause();
        return;
      }
      const timing = segment.events;
      segment.events = [];
      if (segment.timingMask !== 0) {
        if (!rollbackCount) {
          pause();
          return;
        }
        timing.push({
          kind: 'advance',
          frame,
          slot: null,
          tag: applied,
          frameAdv: Math.max(-1, frameAdv | 0),
          rollbacks: rollbackCount(),
        });
      }
      segment.pending.push({
        frame,
        input: { buttons: input.buttons | 0, lx: input.lx, ly: input.ly, cx: input.cx, cy: input.cy },
        timing,
      });
      segment.nextTag++;
    },

    pause,
    rewind,
    stop() {
      clear();
      ledger = [];
      pump();
    },
  };
}
