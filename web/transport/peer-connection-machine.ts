import type { TransportPath } from '../netcode/transport-iface.ts';
import { DIRECT_CONNECT_DEADLINE_MS } from './dual-path.ts';

export const SFU_ATTACH_DEADLINE_MS = 10_000;
export const WS_RECONNECT_DEADLINE_MS = 20_000;
export const HOST_RETURN_WAIT_MS = 5_000;
export const MAX_TRANSPORT_RETRIES = 6;
export const FIXED_RETRY_BACKOFF_MS = [150, 400, 800, 1_600, 3_200, 5_000] as const;

export type PeerConnectionPhase =
  | 'idle'
  | 'sfu-attaching'
  | 'sfu-connected'
  | 'direct-probing'
  | 'direct-connected'
  | 'reconnecting'
  | 'failed';
export type DirectFallbackTrigger =
  | 'ice-failure'
  | 'network-change'
  | 'third-player-join'
  | 'sfu-only-preferred'
  | 'policy-not-2p'
  | 'direct-probe-timeout'
  | 'direct-rtt-degraded'
  | 'sfu-lost';
export type PeerTerminalReason = 'sfu-attach-timeout' | 'retry-exhausted' | 'reconnect-deadline';
export type SignalRejectionReason =
  | 'stale-attempt'
  | 'stale-epoch'
  | 'stale-probe'
  | 'wrong-peer'
  | 'not-probing'
  | 'not-offer-owner'
  | 'glare-rejected';

export interface PeerPolicy {
  readonly activePlayers: number;
  readonly localSfuOnlyPreferred: boolean;
  readonly remoteSfuOnlyPreferred: boolean;
}

export interface PeerConnectionState {
  readonly localSlot: number;
  readonly remoteSlot: number;
  readonly attemptId: number;
  readonly epoch: number;
  readonly phase: PeerConnectionPhase;
  readonly activePath: TransportPath;
  readonly policy: PeerPolicy;
  readonly probeGeneration: number;
  readonly offerSent: boolean;
  readonly remoteOfferAccepted: boolean;
  readonly retryCount: number;
  readonly deadlineAtMs: number | null;
  readonly nextRetryAtMs: number | null;
  readonly lastFallbackTrigger: DirectFallbackTrigger | null;
  readonly lastRejection: SignalRejectionReason | null;
  readonly terminalReason: PeerTerminalReason | null;
}

export type SignalMeta = {
  readonly attemptId: number;
  readonly remoteSlot: number;
  readonly epoch: number;
  readonly probeGeneration: number;
};

export type DirectSignalEvent =
  | ({ readonly type: 'LOCAL_OFFER_SENT' } & SignalMeta)
  | ({ readonly type: 'SIGNAL_OFFER' } & SignalMeta)
  | ({ readonly type: 'SIGNAL_ANSWER' } & SignalMeta)
  | ({ readonly type: 'SIGNAL_ICE_FAILED' } & SignalMeta)
  | ({ readonly type: 'DIRECT_CHANNEL_OPEN'; readonly nowMs: number } & SignalMeta);

export type PeerConnectionEvent =
  | DirectSignalEvent
  | {
      readonly type:
        | 'SFU_ATTACH_START'
        | 'SFU_OPENED'
        | 'SFU_LOST'
        | 'RETRY_ATTEMPT'
        | 'NETWORK_CHANGED'
        | 'DIRECT_RTT_DEGRADED'
        | 'TICK';
      readonly nowMs: number;
    }
  | { readonly type: 'START_DIRECT_PROBE'; readonly nowMs: number; readonly probeGeneration?: number | undefined }
  | { readonly type: 'POLICY_UPDATED'; readonly policy: PeerPolicy }
  | {
      readonly type: 'SESSION_RESET';
      readonly attemptId: number;
      readonly epoch: number;
      readonly policy?: PeerPolicy;
    };

const NO_TIMERS = { deadlineAtMs: null, nextRetryAtMs: null } as const;
const NO_HANDSHAKE = { offerSent: false, remoteOfferAccepted: false } as const;
const RESET_SFU = { activePath: 'sfu', ...NO_HANDSHAKE, ...NO_TIMERS, lastRejection: null } as const;
const isDirectPhase = (p: PeerConnectionPhase): boolean => p === 'direct-probing' || p === 'direct-connected';

/** ADR D7: direct 1v1 fast-path is allowed only for 2 active players when neither prefers SFU-only. */
export function isDirectPolicyEligible(policy: PeerPolicy): boolean {
  return policy.activePlayers === 2 && !policy.localSfuOnlyPreferred && !policy.remoteSfuOnlyPreferred;
}

/** ADR D7: strictly the lower slot owns direct WebRTC offer initiation. */
export function isOfferInitiator(localSlot: number, remoteSlot: number): boolean {
  return localSlot >= 0 && remoteSlot >= 0 && localSlot !== remoteSlot && localSlot < remoteSlot;
}

export function isWaitPhase(phase: PeerConnectionPhase): boolean {
  return phase === 'sfu-attaching' || phase === 'direct-probing' || phase === 'reconnecting';
}

export function getRetryBackoffMs(retryIndex: number): number {
  const i = Math.max(0, Math.min(FIXED_RETRY_BACKOFF_MS.length - 1, Math.trunc(retryIndex)));
  return FIXED_RETRY_BACKOFF_MS[i] ?? 5_000;
}

export function initPeerConnectionState(opts: {
  readonly localSlot: number;
  readonly remoteSlot: number;
  readonly attemptId: number;
  readonly epoch?: number;
  readonly policy: PeerPolicy;
}): PeerConnectionState {
  const { localSlot, remoteSlot, attemptId, epoch = 0, policy } = opts;
  return {
    localSlot,
    remoteSlot,
    attemptId,
    epoch,
    phase: 'idle',
    policy,
    ...RESET_SFU,
    probeGeneration: 0,
    retryCount: 0,
    lastFallbackTrigger: null,
    terminalReason: null,
  };
}

function policyFallbackTrigger(policy: PeerPolicy): DirectFallbackTrigger {
  if (policy.activePlayers > 2) return 'third-player-join';
  if (policy.localSfuOnlyPreferred || policy.remoteSfuOnlyPreferred) return 'sfu-only-preferred';
  return 'policy-not-2p';
}

function fallbackToSfu(s: PeerConnectionState, trigger: DirectFallbackTrigger, policy = s.policy): PeerConnectionState {
  return { ...s, ...RESET_SFU, phase: 'sfu-connected', policy, lastFallbackTrigger: trigger };
}

function failTerminal(s: PeerConnectionState, reason: PeerTerminalReason): PeerConnectionState {
  return { ...s, ...RESET_SFU, phase: 'failed', terminalReason: reason };
}

function rejectSignal(s: PeerConnectionState, reason: SignalRejectionReason): PeerConnectionState {
  return { ...s, lastRejection: reason };
}

function handleDirectSignal(state: PeerConnectionState, event: DirectSignalEvent): PeerConnectionState {
  if (event.remoteSlot !== state.remoteSlot) return rejectSignal(state, 'wrong-peer');
  if (event.attemptId !== state.attemptId) return rejectSignal(state, 'stale-attempt');
  if (event.epoch !== state.epoch) return rejectSignal(state, 'stale-epoch');
  if (event.probeGeneration !== state.probeGeneration) return rejectSignal(state, 'stale-probe');
  if (event.type === 'SIGNAL_ICE_FAILED')
    return isDirectPhase(state.phase) ? fallbackToSfu(state, 'ice-failure') : state;
  if (state.phase !== 'direct-probing') return rejectSignal(state, 'not-probing');
  const initiator = isOfferInitiator(state.localSlot, state.remoteSlot);

  if (event.type === 'LOCAL_OFFER_SENT') {
    return initiator ? { ...state, offerSent: true, lastRejection: null } : rejectSignal(state, 'not-offer-owner');
  }
  if (event.type === 'SIGNAL_OFFER') {
    return initiator
      ? rejectSignal(state, 'glare-rejected')
      : { ...state, remoteOfferAccepted: true, lastRejection: null };
  }
  if (event.type === 'SIGNAL_ANSWER') {
    return initiator && state.offerSent ? { ...state, lastRejection: null } : rejectSignal(state, 'not-offer-owner');
  }
  if (!isDirectPolicyEligible(state.policy)) return fallbackToSfu(state, policyFallbackTrigger(state.policy));
  if (state.deadlineAtMs !== null && event.nowMs >= state.deadlineAtMs) {
    return fallbackToSfu(state, 'direct-probe-timeout');
  }
  if (!(initiator ? state.offerSent : state.remoteOfferAccepted)) return rejectSignal(state, 'not-offer-owner');
  return { ...state, phase: 'direct-connected', activePath: 'direct-1v1', deadlineAtMs: null, lastRejection: null };
}

function enterWait(
  s: PeerConnectionState,
  phase: 'sfu-attaching' | 'direct-probing' | 'reconnecting',
  deadlineAtMs: number,
  extra: Partial<PeerConnectionState> = {},
): PeerConnectionState {
  return { ...s, ...RESET_SFU, phase, deadlineAtMs, retryCount: 0, terminalReason: null, ...extra };
}

/** Pure deterministic transition step for one per-peer D7 P2P+SFU connection state machine. */
export function transitionPeerConnection(state: PeerConnectionState, event: PeerConnectionEvent): PeerConnectionState {
  switch (event.type) {
    case 'SESSION_RESET':
      return initPeerConnectionState({ ...state, ...event, policy: event.policy ?? state.policy });
    case 'SFU_ATTACH_START':
      if (state.phase !== 'idle') return state;
      return enterWait(state, 'sfu-attaching', event.nowMs + SFU_ATTACH_DEADLINE_MS);
    case 'SFU_OPENED':
      if (state.phase !== 'sfu-attaching' && state.phase !== 'reconnecting') return state;
      if (state.deadlineAtMs !== null && event.nowMs >= state.deadlineAtMs) {
        return failTerminal(state, state.phase === 'sfu-attaching' ? 'sfu-attach-timeout' : 'reconnect-deadline');
      }
      return { ...state, ...RESET_SFU, phase: 'sfu-connected', retryCount: 0, terminalReason: null };
    case 'SFU_LOST': {
      if (state.phase === 'idle' || state.phase === 'reconnecting' || state.phase === 'failed') return state;
      return enterWait(state, 'reconnecting', event.nowMs + WS_RECONNECT_DEADLINE_MS, {
        nextRetryAtMs: event.nowMs + getRetryBackoffMs(0),
        lastFallbackTrigger: isDirectPhase(state.phase) ? 'sfu-lost' : state.lastFallbackTrigger,
      });
    }
    case 'RETRY_ATTEMPT': {
      if (state.phase !== 'reconnecting') return state;
      if (state.deadlineAtMs !== null && event.nowMs >= state.deadlineAtMs) {
        return failTerminal(state, 'reconnect-deadline');
      }
      if (state.nextRetryAtMs !== null && event.nowMs < state.nextRetryAtMs) return state;
      if (state.retryCount >= MAX_TRANSPORT_RETRIES) return failTerminal(state, 'retry-exhausted');
      const nextRetryCount = state.retryCount + 1;
      return { ...state, retryCount: nextRetryCount, nextRetryAtMs: event.nowMs + getRetryBackoffMs(nextRetryCount) };
    }
    case 'START_DIRECT_PROBE': {
      if (state.localSlot === state.remoteSlot) return state;
      const responderUpgrade =
        state.phase === 'direct-probing' &&
        !isOfferInitiator(state.localSlot, state.remoteSlot) &&
        !state.remoteOfferAccepted &&
        event.probeGeneration !== undefined &&
        event.probeGeneration > state.probeGeneration;
      if (state.phase !== 'sfu-connected' && !responderUpgrade) return state;
      if (!isDirectPolicyEligible(state.policy))
        return { ...state, lastFallbackTrigger: policyFallbackTrigger(state.policy) };
      return enterWait(state, 'direct-probing', event.nowMs + DIRECT_CONNECT_DEADLINE_MS, {
        probeGeneration:
          event.probeGeneration !== undefined && event.probeGeneration > state.probeGeneration
            ? event.probeGeneration
            : state.probeGeneration + 1,
        lastFallbackTrigger: null,
      });
    }
    case 'DIRECT_RTT_DEGRADED':
      return isDirectPhase(state.phase) ? fallbackToSfu(state, 'direct-rtt-degraded') : state;
    case 'NETWORK_CHANGED':
      return isDirectPhase(state.phase) ? fallbackToSfu(state, 'network-change') : state;
    case 'POLICY_UPDATED':
      if (!isDirectPolicyEligible(event.policy) && isDirectPhase(state.phase)) {
        return fallbackToSfu(state, policyFallbackTrigger(event.policy), event.policy);
      }
      return { ...state, policy: event.policy };
    case 'TICK':
      if (state.deadlineAtMs === null || event.nowMs < state.deadlineAtMs) return state;
      if (state.phase === 'sfu-attaching') return failTerminal(state, 'sfu-attach-timeout');
      if (state.phase === 'direct-probing') return fallbackToSfu(state, 'direct-probe-timeout');
      return state.phase === 'reconnecting' ? failTerminal(state, 'reconnect-deadline') : state;
    default:
      return handleDirectSignal(state, event);
  }
}
