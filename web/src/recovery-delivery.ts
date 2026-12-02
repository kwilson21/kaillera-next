/** Per-recipient recovery lifecycle. The machine decides; the engine only
 * reports events and performs commands. specs/recovery_delivery.qnt.
 * Deadlines use the engine's freeze-credited clock, not independent wall
 * timers that could drop a guest immediately after the host tab freezes. */
import { createCapturePublication } from './capture-publication.ts';
import type { IncidentPlan } from './capture-incident.ts';
import type { CaptureToken } from './capture-reservation.ts';
import {
  acknowledgesDeliveredPush,
  missedDeliveryStep,
  pushDeadlineStep,
  sourceCaptureAllowed,
} from './resync-request.ts';

interface RecoveryInput {
  readonly sid: string;
  readonly slot: number;
  readonly hole: number;
  readonly firstFrame: number;
  readonly now: number;
  readonly pushes: number;
  readonly maxPushes: number;
  readonly timeoutMs: number;
  readonly quietMs: number;
}

interface RecoveryContext extends RecoveryInput {
  readonly attempt: number;
  readonly armedAt: number;
  readonly enqueuedAt: number;
  readonly handedAt: number;
  readonly failedAt: number;
  readonly deliveredBefore: number;
}

type RecoveryPhase = 'sending' | 'awaitingAck' | 'backoff' | 'settled' | 'ended' | 'exhausted';
type CommandType = 'retry' | 'settled' | 'ended' | 'drop';

interface RecoverySnapshot {
  readonly value: RecoveryPhase;
  readonly status: 'active' | 'done';
  readonly context: RecoveryContext;
}

export type RecoveryEvent =
  | { readonly type: 'tick'; readonly now: number; readonly away: boolean; readonly chainProgress: number }
  | { readonly type: 'enqueued'; readonly attempt: number; readonly now: number }
  | { readonly type: 'delivered'; readonly attempt: number; readonly now: number; readonly before: number }
  | { readonly type: 'failed'; readonly attempt: number; readonly now: number }
  | { readonly type: 'acknowledged'; readonly before: number }
  | { readonly type: 'freeze'; readonly gap: number; readonly now: number }
  | { readonly type: 'stop' };

const isDone = (phase: RecoveryPhase): boolean => phase === 'settled' || phase === 'ended' || phase === 'exhausted';

const makeSnapshot = (value: RecoveryPhase, context: RecoveryContext): RecoverySnapshot => ({
  value,
  status: isDone(value) ? 'done' : 'active',
  context,
});

const initialRecovery = (input: RecoveryInput): RecoverySnapshot =>
  makeSnapshot('sending', {
    ...input,
    attempt: 1,
    armedAt: input.now,
    enqueuedAt: -1,
    handedAt: -1,
    failedAt: -1,
    deliveredBefore: -1,
  });

const retryContext = (context: RecoveryContext, now: number): RecoveryContext => ({
  ...context,
  attempt: context.attempt + 1,
  pushes: context.pushes + 1,
  armedAt: now,
  enqueuedAt: -1,
  handedAt: -1,
  failedAt: -1,
  deliveredBefore: -1,
});

interface RecoveryStep {
  readonly snapshot: RecoverySnapshot;
  readonly command?: CommandType;
}

const stepRecovery = (snapshot: RecoverySnapshot, event: RecoveryEvent): RecoveryStep => {
  if (snapshot.status === 'done') return { snapshot };
  const { value, context } = snapshot;

  if (event.type === 'stop') {
    return { snapshot: makeSnapshot('ended', context) };
  }
  if (event.type === 'freeze') {
    return {
      snapshot: makeSnapshot(value, {
        ...context,
        armedAt: Math.min(event.now, context.armedAt + event.gap),
        handedAt: context.handedAt < 0 ? -1 : Math.min(event.now, context.handedAt + event.gap),
        failedAt: context.failedAt < 0 ? -1 : Math.min(event.now, context.failedAt + event.gap),
      }),
    };
  }

  if (value === 'sending') {
    if (event.type === 'enqueued') {
      return event.attempt === context.attempt
        ? { snapshot: makeSnapshot('sending', { ...context, enqueuedAt: event.now }) }
        : { snapshot };
    }
    if (event.type === 'delivered') {
      return event.attempt === context.attempt
        ? {
            snapshot: makeSnapshot('awaitingAck', {
              ...context,
              handedAt: event.now,
              deliveredBefore: event.before,
            }),
          }
        : { snapshot };
    }
    if (event.type === 'failed') {
      return event.attempt === context.attempt
        ? { snapshot: makeSnapshot('backoff', { ...context, failedAt: event.now }) }
        : { snapshot };
    }
    if (event.type === 'tick') {
      const lastProgress = Math.max(context.armedAt, context.enqueuedAt < 0 ? 0 : event.chainProgress);
      const step = pushDeadlineStep(
        true,
        event.away,
        false,
        false,
        false,
        event.now - lastProgress,
        context.quietMs,
        0,
        context.timeoutMs,
        context.pushes,
        context.maxPushes,
      );
      if (step === 'ended') return { snapshot: makeSnapshot('ended', context), command: 'ended' };
      if (step !== 'letGo') return { snapshot };
      if (context.pushes >= context.maxPushes) {
        return { snapshot: makeSnapshot('exhausted', context), command: 'drop' };
      }
      return { snapshot: makeSnapshot('sending', retryContext(context, event.now)), command: 'retry' };
    }
    return { snapshot };
  }

  if (value === 'awaitingAck') {
    if (event.type === 'acknowledged') {
      if (!acknowledgesDeliveredPush(true, context.deliveredBefore, event.before)) return { snapshot };
      return { snapshot: makeSnapshot('settled', context), command: 'settled' };
    }
    if (event.type === 'tick') {
      const step = pushDeadlineStep(
        true,
        event.away,
        false,
        true,
        false,
        0,
        context.quietMs,
        event.now - context.handedAt,
        context.timeoutMs,
        context.pushes,
        context.maxPushes,
      );
      if (step === 'ended') return { snapshot: makeSnapshot('ended', context), command: 'ended' };
      if (step === 'giveUp') return { snapshot: makeSnapshot('exhausted', context), command: 'drop' };
      if (step !== 'pushAgain') return { snapshot };
      return { snapshot: makeSnapshot('sending', retryContext(context, event.now)), command: 'retry' };
    }
    return { snapshot };
  }

  if (value === 'backoff' && event.type === 'tick') {
    if (event.away) return { snapshot: makeSnapshot('ended', context), command: 'ended' };
    const step = missedDeliveryStep(
      true,
      event.now - context.failedAt,
      context.timeoutMs,
      context.pushes,
      context.maxPushes,
    );
    if (step === 'wait') return { snapshot };
    if (step === 'giveUp') return { snapshot: makeSnapshot('exhausted', context), command: 'drop' };
    return { snapshot: makeSnapshot('sending', retryContext(context, event.now)), command: 'retry' };
  }

  return { snapshot };
};

export interface RecoveryAttempt {
  readonly slot: number;
  readonly sid: string;
  readonly sequence: number;
  readonly wireId: number;
}

export interface RecoveryNotice {
  readonly type: CommandType | 'budget-exhausted';
  readonly attempt: RecoveryAttempt;
  readonly pushes: number;
  readonly hole: number;
  readonly firstFrame: number;
  readonly budget?: { readonly scope: 'source' | 'room'; readonly used: number; readonly limit: number };
  /** The frame minus delay of the state the attempt delivered (-1: none). */
  readonly deliveredBefore?: number;
  /** The attempt is a follow-up (RecoveryManager.followUp), not a broadcast's. */
  readonly followUp?: boolean;
}

/** What becomes of a settled recipient a later broadcast skipped. */
export type FollowUpOutcome =
  | { readonly kind: 'none' }
  /** The state it settled on was taken at or after that broadcast's frame. */
  | { readonly kind: 'covered'; readonly frame: number }
  /** The room's capture budget is spent: left to the guest's own resync. */
  | { readonly kind: 'budget'; readonly used: number; readonly limit: number }
  | { readonly kind: 'push'; readonly attempt: RecoveryAttempt };

export interface RecoveryTiming {
  readonly timeoutMs: number;
  readonly quietMs: number;
  readonly maxPushes: number;
}

export const createRecoveryManager = (timing: RecoveryTiming, issue: (notice: RecoveryNotice) => void) => {
  // Never reset across matches/reconnects: an old ACK cannot name a new attempt.
  let nextWireId = 0;
  const publication = createCapturePublication();
  const publicationAttempts = new WeakMap<CaptureToken, ReadonlySet<RecoveryAttempt>>();
  const originalSource = new WeakMap<RecoveryAttempt, number>();
  const records = new Map<number, { snapshot: RecoverySnapshot; token: RecoveryAttempt; followUp?: boolean }>();
  const owedFollowUp = new Map<number, { hole: number; firstFrame: number; pushes: number }>();
  const counts = new Map<number, Map<number, number>>();
  const sourceCaptures = new Map<string, number[]>();
  let connectionIdentities = new WeakMap<object, string>();
  let roomCaptures: number[] = [];
  const budgetNotified = new Set<string>();
  const sourceBySlot = new Map<number, string>();
  const SOURCE_CAPTURE_WINDOW_MS = 30000;
  const SOURCE_CAPTURE_LIMIT = 3;
  const ROOM_CAPTURE_LIMIT = 9;

  const count = (slot: number, hole: number) => counts.get(slot)?.get(hole) ?? 0;
  const remember = (slot: number, hole: number, pushes: number) => {
    let history = counts.get(slot);
    if (!history) {
      history = new Map();
      counts.set(slot, history);
    }
    history.set(hole, pushes);
  };

  const send = (slot: number, event: RecoveryEvent): void => {
    const record = records.get(slot);
    if (!record) return;
    const { snapshot: next, command } = stepRecovery(record.snapshot, event);
    record.snapshot = next;
    if (next.context.attempt !== record.token.sequence)
      record.token = Object.freeze({
        slot,
        sid: next.context.sid,
        sequence: next.context.attempt,
        wireId: ++nextWireId,
      });
    let notice: RecoveryNotice | null = null;
    if (command !== undefined) {
      const { pushes, hole, firstFrame, deliveredBefore } = next.context;
      if (command === 'retry') remember(slot, hole, pushes);
      if (command === 'settled' || command === 'ended') counts.delete(slot);
      if (command !== 'settled') owedFollowUp.delete(slot);
      notice = record.followUp
        ? {
            type: command,
            attempt: record.token,
            pushes,
            hole,
            firstFrame,
            deliveredBefore,
            followUp: true,
          }
        : {
            type: command,
            attempt: record.token,
            pushes,
            hole,
            firstFrame,
            deliveredBefore,
          };
    }
    if (next.status === 'done') records.delete(slot);
    if (notice !== null) issue(notice);
  };

  return {
    publication,
    openPublication(plan: IncidentPlan, attempts: readonly RecoveryAttempt[], now: number): CaptureToken | undefined {
      const initiating = plan.capture.recipients.find((p) => p.id === plan.capture.owner.id);
      if (
        !initiating ||
        plan.capture.deadline - now > 1500 ||
        attempts.length < 1 ||
        attempts.length !== plan.capture.recipients.length ||
        new Set(attempts).size !== attempts.length ||
        !attempts.every(
          (a) =>
            records.get(a.slot)?.token === a &&
            records.get(a.slot)?.snapshot.context.firstFrame === plan.capture.frame &&
            originalSource.get(a) === initiating.slot &&
            plan.capture.recipients.some(({ slot, id }) => slot === a.slot && id === a.sid),
        )
      )
        return undefined;
      const token = publication.open(plan, now);
      if (token) publicationAttempts.set(token, new Set(attempts));
      return token;
    },
    ownsPublication(token: CaptureToken, attempts: readonly RecoveryAttempt[]): boolean {
      const opened = publicationAttempts.get(token);
      return (
        !!opened &&
        attempts.length === opened.size &&
        new Set(attempts).size === attempts.length &&
        attempts.every((a) => opened.has(a) && records.get(a.slot)?.token === a)
      );
    },
    held: (slot: number, hole: number, enabled = true): boolean =>
      !enabled || records.has(slot) || count(slot, hole) >= timing.maxPushes,
    begin: (
      sourceSlot: number,
      hole: number,
      recipients: readonly { sid: string; slot: number; playerId?: string; connection?: object }[],
      frame: number,
      now: number,
      enabled: boolean,
    ): readonly RecoveryAttempt[] => {
      if (!enabled || records.has(sourceSlot) || count(sourceSlot, hole) >= timing.maxPushes) return [];
      const source = recipients.find(({ slot }) => slot === sourceSlot);
      if (!source) return [];
      if (source.connection && source.playerId) connectionIdentities.set(source.connection, source.playerId);
      const playerId = source.playerId ?? (source.connection && connectionIdentities.get(source.connection));
      const sourceKey = playerId ? `player:${playerId}` : `unidentified-slot:${sourceSlot}`;
      for (const [identity, times] of sourceCaptures) {
        if (times.every((at) => now - at >= SOURCE_CAPTURE_WINDOW_MS)) {
          sourceCaptures.delete(identity);
          budgetNotified.delete(identity);
        }
      }
      sourceBySlot.set(sourceSlot, sourceKey);
      const recent = (sourceCaptures.get(sourceKey) ?? []).filter((at) => now - at < SOURCE_CAPTURE_WINDOW_MS);
      sourceCaptures.set(sourceKey, recent);
      roomCaptures = roomCaptures.filter((at) => now - at < SOURCE_CAPTURE_WINDOW_MS);
      if (
        !sourceCaptureAllowed(recent.length, SOURCE_CAPTURE_LIMIT) ||
        !sourceCaptureAllowed(roomCaptures.length, ROOM_CAPTURE_LIMIT)
      ) {
        if (!budgetNotified.has(sourceKey)) {
          budgetNotified.add(sourceKey);
          issue({
            type: 'budget-exhausted',
            budget: !sourceCaptureAllowed(recent.length, SOURCE_CAPTURE_LIMIT)
              ? { scope: 'source', used: recent.length, limit: SOURCE_CAPTURE_LIMIT }
              : { scope: 'room', used: roomCaptures.length, limit: ROOM_CAPTURE_LIMIT },
            attempt: Object.freeze({ sid: source.sid, slot: source.slot, sequence: 0, wireId: 0 }),
            pushes: recent.length,
            hole,
            firstFrame: frame,
          });
        }
        return [];
      }
      budgetNotified.delete(sourceKey);
      recent.push(now);
      roomCaptures.push(now);
      const pushes = count(sourceSlot, hole) + 1;
      remember(sourceSlot, hole, pushes);
      return recipients.flatMap(({ sid, slot }) => {
        if (records.has(slot)) {
          owedFollowUp.set(slot, { hole, firstFrame: frame, pushes });
          return [];
        }
        owedFollowUp.delete(slot);
        const snapshot = initialRecovery({
          sid,
          slot,
          hole,
          firstFrame: frame,
          now,
          pushes,
          ...timing,
        });
        const token = Object.freeze({ sid, slot, sequence: 1, wireId: ++nextWireId });
        originalSource.set(token, sourceSlot);
        records.set(slot, { snapshot, token });
        return [token];
      });
    },
    followUp: (attempt: RecoveryAttempt, now: number, settledFrame = -1): FollowUpOutcome => {
      const owed = owedFollowUp.get(attempt.slot);
      owedFollowUp.delete(attempt.slot);
      if (!owed || records.has(attempt.slot)) return { kind: 'none' };
      if (settledFrame >= owed.firstFrame) return { kind: 'covered', frame: settledFrame };
      roomCaptures = roomCaptures.filter((at) => now - at < SOURCE_CAPTURE_WINDOW_MS);
      if (!sourceCaptureAllowed(roomCaptures.length, ROOM_CAPTURE_LIMIT))
        return { kind: 'budget', used: roomCaptures.length, limit: ROOM_CAPTURE_LIMIT };
      roomCaptures.push(now);
      const snapshot = initialRecovery({
        sid: attempt.sid,
        slot: attempt.slot,
        hole: owed.hole,
        firstFrame: owed.firstFrame,
        now,
        pushes: owed.pushes,
        ...timing,
      });
      const token = Object.freeze({ sid: attempt.sid, slot: attempt.slot, sequence: 1, wireId: ++nextWireId });
      records.set(attempt.slot, { snapshot, token, followUp: true });
      return { kind: 'push', attempt: token };
    },
    current: (attempt: RecoveryAttempt): boolean => records.get(attempt.slot)?.token === attempt,
    entries: (): readonly RecoveryAttempt[] => [...records.values()].map((record) => record.token),
    event: (attempt: RecoveryAttempt, event: RecoveryEvent): void => {
      if (records.get(attempt.slot)?.token === attempt) send(attempt.slot, event);
    },
    acknowledge: (slot: number, before: number, wireId: number): void => {
      if (!Number.isSafeInteger(wireId) || wireId <= 0 || records.get(slot)?.token.wireId !== wireId) return;
      send(slot, { type: 'acknowledged', before });
    },
    freeze: (gap: number, now: number): void => {
      for (const slot of records.keys()) send(slot, { type: 'freeze', gap, now });
    },
    reset: (slot: number): void => {
      const identity = sourceBySlot.get(slot);
      if (identity) budgetNotified.delete(identity);
      sourceBySlot.delete(slot);
      send(slot, { type: 'stop' });
      records.delete(slot);
      counts.delete(slot);
      owedFollowUp.delete(slot);
    },
    resetAll: (): void => {
      publication.discard();
      for (const slot of records.keys()) send(slot, { type: 'stop' });
      records.clear();
      counts.clear();
      owedFollowUp.clear();
      sourceCaptures.clear();
      connectionIdentities = new WeakMap();
      roomCaptures = [];
      sourceBySlot.clear();
      budgetNotified.clear();
    },
    forgetHistory: (slot: number): void => {
      counts.delete(slot);
    },
    state: (slot: number): string | null => records.get(slot)?.snapshot.value ?? null,
  };
};
