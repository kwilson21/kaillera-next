import { MAX_DELAY, MAX_PLAYERS } from '../../shared/constants.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';

export interface InputTailEntry {
  readonly slot: number;
  readonly frame: number;
  readonly input: N64Input;
}

/**
 * D18 Unified Admission Primitive.
 * One pre-step bundle serves late join, reconnect within grace, frozen-tab return,
 * solo-at-delay-0 -> 2P transitions, and opt-in manual resync.
 */
export interface AdmissionBundle {
  readonly attemptId: number;
  readonly coreBuildId: string;
  /** Confirmed snapshot frame H (immutable ground truth). */
  readonly snapshotFrame: number;
  /** Explicit frame at which admitted peer begins live stepping (>= snapshotFrame). */
  readonly admissionFrame: number;
  /** Fixed input delay for this attempt (0 for solo, 1..12 for multiplayer). */
  readonly delay: number;
  readonly activeSlots: readonly number[];
  /** Opaque serialized state bytes (RDRAM + CPU/CP0/TLB + SoftFloat + 18 hidden words + HLE). */
  readonly snapshotBytes: Uint8Array;
  /** Seeded applied_tag_frame history covering [snapshotFrame - delay .. snapshotFrame]. */
  readonly appliedTagFrames: ReadonlyArray<readonly [number, number]>;
  /** Contiguous input tail covering [snapshotFrame .. admissionFrame - 1] for all active slots. */
  readonly inputTail: readonly InputTailEntry[];
}

export interface AdmissionValidation {
  readonly ok: boolean;
  readonly reason: string | null;
}

export function validateAdmissionBundle(bundle: AdmissionBundle, expectedCoreBuildId: string): AdmissionValidation {
  if (bundle.coreBuildId !== expectedCoreBuildId) {
    return { ok: false, reason: `coreBuildId mismatch: ${bundle.coreBuildId} !== ${expectedCoreBuildId}` };
  }
  if (!Number.isInteger(bundle.snapshotFrame) || bundle.snapshotFrame < 0) {
    return { ok: false, reason: 'Invalid snapshotFrame' };
  }
  if (!Number.isInteger(bundle.admissionFrame) || bundle.admissionFrame < bundle.snapshotFrame) {
    return { ok: false, reason: 'admissionFrame must be >= snapshotFrame' };
  }
  if (!Number.isInteger(bundle.delay) || bundle.delay < 0 || bundle.delay > MAX_DELAY) {
    return { ok: false, reason: `delay ${bundle.delay} outside [0, ${MAX_DELAY}]` };
  }
  if (bundle.activeSlots.length < 1 || bundle.activeSlots.length > MAX_PLAYERS) {
    return { ok: false, reason: 'Invalid activeSlots count' };
  }
  if (bundle.snapshotBytes.byteLength === 0) {
    return { ok: false, reason: 'Empty snapshotBytes' };
  }

  // Verify contiguous input tail coverage for [snapshotFrame .. admissionFrame - 1] across active slots.
  const present = new Set<string>();
  for (const entry of bundle.inputTail) {
    present.add(`${entry.slot}:${entry.frame}`);
  }
  for (let f = bundle.snapshotFrame; f < bundle.admissionFrame; f += 1) {
    for (const slot of bundle.activeSlots) {
      if (!present.has(`${slot}:${f}`)) {
        return { ok: false, reason: `Missing contiguous tail input for slot ${slot} frame ${f}` };
      }
    }
  }

  // Verify applied_tag_frame history is non-empty when snapshotFrame > 0 (D18).
  if (bundle.snapshotFrame > 0 && bundle.appliedTagFrames.length === 0) {
    return { ok: false, reason: 'Missing seeded applied_tag_frame history' };
  }

  return { ok: true, reason: null };
}
