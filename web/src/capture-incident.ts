import type {
  CaptureEvidence,
  CaptureIntent,
  CaptureToken,
  PeerVersion,
  RecipientVersion,
  Release,
  SealResult,
  createCaptureReservation,
} from './capture-reservation.ts';

export type IncidentPolicy = 'single-owner' | 'all-owners';
export interface IncidentPlan {
  readonly capture: CaptureIntent;
  readonly owners: readonly RecipientVersion[];
  /** All active non-host owners, even if a recipient's transfer is already busy. */
  readonly topology: readonly RecipientVersion[];
}
export interface OwnerReceipt {
  readonly epoch: number;
  /** This is the caller's proved, complete exact-ID set, not a wire ACK. */
  readonly complete: boolean;
  readonly currentOwner: RecipientVersion;
}
export interface NativeFence {
  readonly epoch: number;
  readonly jsFrame: number;
  readonly nativeFrame: number;
  readonly activeOwners: readonly RecipientVersion[];
  readonly allRequiredInputsConfirmed: boolean;
  readonly pendingRollback: boolean;
  readonly replayDepth: number;
  readonly failedRollbacks: number;
  readonly initialFailedRollbacks: number;
}

type Slot = 1 | 2 | 3;

interface IncidentContext {
  readonly token: CaptureToken;
  readonly deadline: number;
  readonly primary: PeerVersion;
  readonly owners: readonly RecipientVersion[];
  readonly topology: readonly RecipientVersion[];
  readonly proved: readonly Slot[];
}

type Lease = Pick<ReturnType<typeof createCaptureReservation>, 'open' | 'seal' | 'cancel'>;
export type IncidentState = 'idle' | 'collecting' | 'awaitingReplay' | 'sealing' | 'sealed' | 'expired' | 'cancelled';
type ActivePhase = Exclude<IncidentState, 'idle'>;
type Terminal = { readonly state: 'expired' | 'cancelled'; readonly release: Release | undefined };

interface IncidentSnapshot {
  readonly value: ActivePhase;
  readonly status: 'active' | 'done';
  readonly context: IncidentContext;
}

type IncidentEvent =
  | { readonly type: 'owner'; readonly receipt: OwnerReceipt; readonly now: number }
  | { readonly type: 'trySeal'; readonly native: NativeFence; readonly now: number }
  | { readonly type: 'sealFailed' }
  | { readonly type: 'sealed' }
  | { readonly type: 'clock'; readonly epoch: number; readonly now: number }
  | { readonly type: 'cancel' };

const live = (now: number, deadline: number) => Number.isFinite(now) && now >= 0 && now < deadline;
const samePeer = (a: PeerVersion, b: PeerVersion) => a.id === b.id && a.generation === b.generation;
const sameOwner = (a: RecipientVersion, b: RecipientVersion) => a.slot === b.slot && samePeer(a, b);
const nativeMatches = (ctx: IncidentContext, n: NativeFence, now: number): boolean =>
  live(now, ctx.deadline) &&
  n.epoch === ctx.token.epoch &&
  n.jsFrame === ctx.token.frame &&
  n.nativeFrame === ctx.token.frame &&
  n.activeOwners.length === ctx.topology.length &&
  ctx.topology.every((owner) => {
    const atSlot = n.activeOwners.filter((current) => current.slot === owner.slot);
    return atSlot.length === 1 && atSlot.some((current) => sameOwner(owner, current));
  }) &&
  n.allRequiredInputsConfirmed &&
  !n.pendingRollback &&
  n.replayDepth === 0 &&
  Number.isSafeInteger(n.initialFailedRollbacks) &&
  n.initialFailedRollbacks >= 0 &&
  n.failedRollbacks === n.initialFailedRollbacks;

const isDone = (phase: ActivePhase): boolean => phase === 'sealed' || phase === 'expired' || phase === 'cancelled';

const makeSnapshot = (value: ActivePhase, context: IncidentContext): IncidentSnapshot => ({
  value,
  status: isDone(value) ? 'done' : 'active',
  context,
});

const stepIncident = (snapshot: IncidentSnapshot, event: IncidentEvent): IncidentSnapshot => {
  if (snapshot.status === 'done') return snapshot;
  const { value, context } = snapshot;

  if (event.type === 'cancel') return makeSnapshot('cancelled', context);
  if (event.type === 'clock') {
    if (event.epoch !== context.token.epoch) return makeSnapshot('cancelled', context);
    if (!live(event.now, context.deadline)) return makeSnapshot('expired', context);
    return snapshot;
  }

  if (value === 'collecting' && event.type === 'owner') {
    const owner = event.receipt.currentOwner;
    if (
      !live(event.now, context.deadline) ||
      context.token.epoch !== event.receipt.epoch ||
      !event.receipt.complete ||
      !context.owners.some((p) => sameOwner(p, owner)) ||
      context.proved.includes(owner.slot)
    )
      return snapshot;
    const proved = [...context.proved, owner.slot];
    const next = { ...context, proved };
    return proved.length === context.owners.length
      ? makeSnapshot('awaitingReplay', next)
      : makeSnapshot('collecting', next);
  }

  if (value === 'awaitingReplay' && event.type === 'trySeal') {
    return nativeMatches(context, event.native, event.now) ? makeSnapshot('sealing', context) : snapshot;
  }

  if (value === 'sealing') {
    if (event.type === 'sealFailed') return makeSnapshot('awaitingReplay', context);
    if (event.type === 'sealed') return makeSnapshot('sealed', context);
  }

  return snapshot;
};

/** Scratch supervisor adapter; eventual owner is the existing recovery manager. */
export const createCaptureIncident = (lease: Lease, policy: IncidentPolicy = 'single-owner') => {
  let snapshot: IncidentSnapshot | undefined;
  const push = (event: IncidentEvent): void => {
    if (snapshot) snapshot = stepIncident(snapshot, event);
  };
  const matchesActive = (token: CaptureToken) => snapshot?.status === 'active' && snapshot.context.token === token;
  const state = (): IncidentState => snapshot?.value ?? 'idle';

  return {
    state,
    open(plan: IncidentPlan, now: number): CaptureToken | undefined {
      if (
        snapshot?.status === 'active' ||
        plan.owners.length < 1 ||
        plan.owners.length > (policy === 'single-owner' ? 1 : 3) ||
        new Set(plan.owners.map((owner) => owner.slot)).size !== plan.owners.length ||
        new Set(plan.owners.map((owner) => owner.id)).size !== plan.owners.length ||
        !plan.owners.some((owner) => samePeer(owner, plan.capture.owner)) ||
        !plan.owners.every((owner) => plan.capture.recipients.some((peer) => sameOwner(owner, peer))) ||
        plan.topology.length < 2 ||
        plan.topology.length > 3 ||
        new Set(plan.topology.map((owner) => owner.slot)).size !== plan.topology.length ||
        new Set(plan.topology.map((owner) => owner.id)).size !== plan.topology.length ||
        !plan.capture.recipients.every((recip) => plan.topology.some((owner) => sameOwner(owner, recip)))
      )
        return undefined;
      const token = lease.open(plan.capture, now);
      if (!token) return undefined;
      snapshot = makeSnapshot('collecting', {
        token,
        deadline: plan.capture.deadline,
        primary: { ...plan.capture.owner },
        owners: plan.owners.map((owner) => ({ ...owner })),
        topology: plan.topology.map((owner) => ({ ...owner })),
        proved: [],
      });
      return token;
    },
    reportOwner(token: CaptureToken, receipt: OwnerReceipt, now: number): void {
      if (matchesActive(token)) push({ type: 'owner', receipt, now });
    },
    tick(epoch: number, now: number): Terminal | undefined {
      if (snapshot?.status !== 'active') return undefined;
      const { token } = snapshot.context;
      push({ type: 'clock', epoch, now });
      const terminal = state();
      if (terminal === 'cancelled' || terminal === 'expired')
        return { state: terminal, release: lease.cancel(token, epoch, now) };
      return undefined;
    },
    cancel(token: CaptureToken, epoch: number, now: number): Release | undefined {
      if (matchesActive(token)) push({ type: 'cancel' });
      return lease.cancel(token, epoch, now);
    },
    trySeal(
      token: CaptureToken,
      now: () => number,
      observe: () => NativeFence,
      read: () => Uint8Array,
    ): SealResult | undefined {
      if (!matchesActive(token) || snapshot?.value !== 'awaitingReplay') return undefined;
      const ctx = snapshot.context;
      const initial = observe();
      if (!matchesActive(token)) return undefined;
      push({ type: 'trySeal', native: initial, now: now() });
      if (state() !== 'sealing') return undefined;
      const proof = (): CaptureEvidence => {
        const n = observe();
        return {
          epoch: n.epoch,
          frame: n.jsFrame,
          nativeFrame: n.nativeFrame,
          owner: ctx.primary,
          inputsConfirmed: nativeMatches(ctx, n, now()),
          replayIdle: n.replayDepth === 0 && !n.pendingRollback,
        };
      };
      let result: SealResult | undefined;
      try {
        result = lease.seal(token, now, proof, read);
      } finally {
        if (matchesActive(token)) push({ type: result ? 'sealed' : 'sealFailed' });
      }
      return result;
    },
  };
};
