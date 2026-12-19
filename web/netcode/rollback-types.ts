import type { N64Input } from '../../shared/protocol/wire-codec.ts';

export interface CoreSnapshot {
  readonly frame: number;
  readonly bytes: Uint8Array;
  readonly rdramHash: number;
  readonly cpuHash: number;
}

export interface ConfirmedHashes {
  readonly rdramHash: number;
  readonly cpuHash: number;
}

/**
 * Pluggable simulation interface satisfied by both CoreWorker (WASM) and DST fake core.
 */
export interface SimulationCore {
  readonly coreBuildId: string;
  getFrame(): number;
  stepFrame(inputsBySlot: ReadonlyMap<number, N64Input>, headless: boolean): void;
  saveSnapshot(): CoreSnapshot;
  loadSnapshot(bytes: Uint8Array, frame: number): void;
  getConfirmedHashes(): ConfirmedHashes;
}

export interface DesyncNotice {
  readonly attemptId: number;
  readonly frame: number;
  readonly localRdramHash: number;
  readonly remoteRdramHash: number;
  readonly remoteSlot: number;
}

export interface RollbackSessionConfig {
  readonly attemptId: number;
  readonly localSlot: number;
  readonly activeSlots: readonly number[];
  /** Fixed for the entire attempt (0 for solo, 1..12 for multiplayer; changing starts a new attempt). */
  readonly delay: number;
  readonly hashCadenceFrames?: number;
  /** Wall-clock deadline (ms) for continuous edge-stall before returning `'stalled-timeout'`. */
  readonly edgeStallDeadlineMs?: number;
  readonly onDesyncNotice?: (notice: DesyncNotice) => void;
  /** Test-only mutant hook (K4): skips applied_tag_frame seeding on admission when true. */
  readonly mutantSkipTagSeed?: boolean;
  /** Test-only mutant hook (K4): overrides exact input equality check when provided. */
  readonly mutantInputEquals?: (a: N64Input, b: N64Input) => boolean;
}

export type TickAction = 'stepped' | 'throttled-hard' | 'stalled-edge' | 'stalled-timeout' | 'replayed-and-stepped';

export interface RollbackStats {
  rollbacks: number;
  replayFrames: number;
  maxRollbackDepth: number;
  edgeStalls: number;
  hardThrottles: number;
  desyncNotices: number;
  packetsDecoded: number;
  packetsRejected: number;
}
