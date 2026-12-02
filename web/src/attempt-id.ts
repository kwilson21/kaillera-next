/**
 * Pure `attemptId` guard for WebRTC signaling (H15).
 *
 * Every `webrtc-signal` a page sends carries `attemptId` `{ page, attempt }`:
 * the page's random id (made once when it loads) and its 1-based count of the
 * offers it has made to that peer. An offer carries its own; an answer and a
 * candidate carry the one of the offer their connection was made for. Legacy
 * peers that send no `attemptId` are accepted as before (`incoming === null`).
 *
 * Replaces the 1,245-line unwired `peer-connection.ts` + `peer-driver.ts`
 * Effect/XState shadow machinery with pure, zero-dependency predicates that
 * `netplay-rollback.js` enforces directly in `onWebRTCSignal` and mesh heal.
 */
import { offerForConnection } from './streaming/attempt.ts';
import { isPlainRecord, type WirePayload } from './wire.ts';

/** Which connection attempt a WebRTC signal or peer connection belongs to. */
export interface Attempt {
  readonly page: string;
  readonly attempt: number;
}

const MAX_PAGE_CODE_POINTS = 64;

const codePointLength = (str: string): number => {
  let count = 0;
  for (const _cp of str) count += 1;
  return count;
};

/** The `attemptId` of a `webrtc-signal`, or null when it has none or one that is not well formed. */
export const readAttemptId = (value: WirePayload | undefined): Attempt | null => {
  if (!isPlainRecord(value)) return null;
  const { page, attempt } = value;
  if (typeof page !== 'string' || page.length === 0 || codePointLength(page) > MAX_PAGE_CODE_POINTS) return null;
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt <= 0) return null;
  return { page, attempt };
};

/** Only offers from the same page have an ordered attempt count. */
export const isOlderAttempt = (signal: Attempt | null, held: Attempt | null | undefined): boolean =>
  !!signal && !!held && offerForConnection(true, held.page, held.attempt, signal.page, signal.attempt) === 'drop';

/** A new id for this page: random, made once when it loads. */
export const newPageId = (): string => {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
};

/**
 * Should an incoming WebRTC offer be applied to the held connection?
 *
 * Drops strictly older offers from the same remote page (`incoming.attempt < held.attempt`).
 * Accepts offers from a newer attempt, same attempt (renegotiation), a different
 * page (peer reload or initiator swap), when no attempt is held yet, or from
 * legacy peers that omit `attemptId`.
 */
export const offerApplies = (held: Attempt | null | undefined, incoming: Attempt | null | undefined): boolean => {
  if (!incoming || !held) return true;
  if (incoming.page !== held.page) return true;
  return incoming.attempt >= held.attempt;
};

/**
 * Should an incoming WebRTC answer be applied to the held connection?
 *
 * Requires the connection to be awaiting an answer (`pc.signalingState === 'have-local-offer'`)
 * and—when the answer carries an `attemptId`—for it to match the held offer's
 * `{ page, attempt }` exactly.
 */
export const answerApplies = (
  awaitingAnswer: boolean,
  held: Attempt | null | undefined,
  incoming: Attempt | null | undefined,
): boolean => {
  if (!awaitingAnswer) return false;
  if (!incoming) return true;
  if (!held) return false;
  return incoming.page === held.page && incoming.attempt === held.attempt;
};

/**
 * Should an incoming ICE candidate be applied to the held connection?
 *
 * When both the connection and the candidate carry an `attemptId`, they must
 * match exactly so delayed candidates from a replaced attempt never reach the
 * new connection. Pre-offer candidates (`!held`) and legacy candidates
 * (`!incoming`) are allowed.
 */
export const candidateApplies = (held: Attempt | null | undefined, incoming: Attempt | null | undefined): boolean => {
  if (!incoming || !held) return true;
  return incoming.page === held.page && incoming.attempt === held.attempt;
};

export type RollbackSignalKind = 'offer' | 'answer' | 'candidate';

/** Convenience dispatcher for `onWebRTCSignal` in `netplay-rollback.js`. */
export const signalApplies = (
  kind: RollbackSignalKind,
  opts: {
    readonly awaitingAnswer?: boolean;
    readonly held: Attempt | null | undefined;
    readonly incoming: Attempt | null | undefined;
  },
): boolean => {
  if (kind === 'offer') return offerApplies(opts.held, opts.incoming);
  if (kind === 'answer') return answerApplies(opts.awaitingAnswer ?? false, opts.held, opts.incoming);
  return candidateApplies(opts.held, opts.incoming);
};

/**
 * One-side mesh heal rule: when two players notice a dead channel between them,
 * only the lower slot resets and offers while the higher slot waits for that offer.
 * Falls back to `true` if either slot is not a valid player slot.
 */
export const shouldOfferOnHeal = (mySlot: number | null | undefined, theirSlot: number | null | undefined): boolean => {
  const validMy = typeof mySlot === 'number' && Number.isInteger(mySlot) && mySlot >= 0;
  const validTheir = typeof theirSlot === 'number' && Number.isInteger(theirSlot) && theirSlot >= 0;
  if (!validMy || !validTheir) return true;
  return mySlot < theirSlot;
};
