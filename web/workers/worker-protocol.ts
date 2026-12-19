import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { NativePause } from '../../shared/roms/native-pause.ts';
import type { GameplayQualitySummary } from '../netcode/gameplay-quality.ts';

/**
 * Main thread <-> WASM core worker message protocol (types only; no runtime code).
 *
 * Every message carries the `generation` of the worker boot it belongs to. The main thread drops
 * out-of-generation worker messages; the worker ignores in-messages whose generation differs from
 * the one it booted with (`boot` itself sets it). A booted worker is never reconfigured: a new
 * attempt means a new `boot` on a fresh Worker + fresh canvas.
 */

/** `streaming` rooms boot as `rollback` until Stage 6. */
export type AttemptMode = 'rollback' | 'lockstep';

export type WorkerErrorCode = 'stall-timeout' | 'classic-rollback-invariant' | 'step-failed' | 'boot-failed';

export type WasmWorkerBootMessage = {
  readonly kind: 'boot';
  readonly generation: number;
  readonly canvas: OffscreenCanvas;
  readonly inputSab: SharedArrayBuffer;
  readonly audioSab: SharedArrayBuffer;
  readonly audioSampleRate: number;
  readonly romBuffer: ArrayBuffer;
  readonly romSha256?: string | null | undefined;
  readonly attemptId: number;
  readonly localSlot: number;
  /** Bits 0..3 = slots participating in this attempt. */
  readonly activeSlotMask: number;
  readonly delayFrames: number;
  readonly mode: AttemptMode;
  readonly streamingHost?: boolean;
  readonly resFactor?: 1 | 2 | 3 | 4;
  readonly earlyVideo?: boolean;
  readonly neuralEnabled?: boolean;
  readonly neuralModelB64?: string;
};

export type WasmWorkerInMessage =
  | WasmWorkerBootMessage
  | {
      readonly kind: 'remote-input';
      readonly generation: number;
      readonly slot: number;
      readonly frame: number;
      readonly input: N64Input;
    }
  | {
      readonly kind: 'remote-input-batch';
      readonly generation: number;
      readonly slot: number;
      readonly startFrame: number;
      readonly frames: readonly N64Input[];
      readonly ackFrame?: number | undefined;
      readonly resyncGen?: number | undefined;
      readonly nackMask?: number | undefined;
    }
  | {
      readonly kind: 'streaming-input';
      readonly generation: number;
      readonly slot: number;
      readonly input: N64Input;
    }
  /** Ack a remote peer reported in an input packet (D7): drives stalled-retransmit gap repair. */
  | { readonly kind: 'remote-ack'; readonly generation: number; readonly slot: number; readonly ackFrame: number }
  | {
      readonly kind: 'gap-ask';
      readonly generation: number;
      readonly fromSlot: number;
      readonly targetSlot: number;
      readonly fromFrame: number;
      readonly toFrame: number;
    }
  | {
      readonly kind: 'set-early-video';
      readonly generation: number;
      readonly enabled: boolean;
    }
  | {
      readonly kind: 'set-neural-enabled';
      readonly generation: number;
      readonly enabled: boolean;
    }
  | {
      readonly kind: 'load-neural-weights';
      readonly generation: number;
      readonly modelB64: string;
    }
  | {
      readonly kind: 'query-frontier';
      readonly generation: number;
      readonly requestId: number;
      readonly departedSlot: number;
    }
  | { readonly kind: 'sample-render-hash'; readonly generation: number; readonly requestId: number }
  | {
      readonly kind: 'capture-frame';
      readonly generation: number;
      readonly requestId: number;
      readonly maxWidth: number;
      readonly maxHeight: number;
      readonly quality: number;
    }
  | {
      readonly kind: 'seal-slot';
      readonly generation: number;
      readonly departedSlot: number;
      readonly sealFrame: number;
    }
  | { readonly kind: 'set-disconnected-slots'; readonly generation: number; readonly mask: number }
  | { readonly kind: 'pause'; readonly generation: number }
  | { readonly kind: 'resume'; readonly generation: number }
  | {
      readonly kind: 'export-resync-snapshot';
      readonly generation: number;
      readonly requestId: number;
      readonly targetFrame: number;
    }
  | ({
      readonly kind: 'install-resync-snapshot';
      readonly targetFrame: number;
      readonly snapshotBytes: ArrayBuffer;
    } & ResyncRpc)
  | { readonly kind: 'export-checkpoint-snapshot'; readonly generation: number; readonly requestId: string }
  | { readonly kind: 'read-session-save'; readonly generation: number; readonly requestId: number }
  /** Stop loop, destroy engine, `WEBGL_lose_context.loseContext()`, then post `stopped`. */
  | { readonly kind: 'stop'; readonly generation: number };

type ResyncRpc = { readonly generation: number; readonly requestId: number };

export interface LocalInputPacket {
  readonly attemptId: number;
  readonly slot: number;
  readonly startFrame: number;
  readonly ackFrame: number;
  readonly frames: readonly N64Input[];
  readonly targetSlot?: number;
  readonly ext?: boolean | undefined;
  readonly nackMask?: number | undefined;
}

export type WasmWorkerOutMessage =
  | {
      readonly kind: 'ready';
      readonly generation: number;
      readonly frame: number;
      readonly numPlayers: number;
      readonly activeSlotMask: number;
    }
  | ({
      readonly kind: 'local-input';
      readonly generation: number;
      readonly localOnly?: boolean;
    } & LocalInputPacket)
  | {
      readonly kind: 'gap-ask';
      readonly generation: number;
      readonly attemptId: number;
      readonly targetSlot: number;
      readonly fromFrame: number;
      readonly toFrame: number;
    }
  | {
      readonly kind: 'stats';
      readonly generation: number;
      readonly frame: number;
      readonly rollbacks: number;
      readonly fps: number;
      readonly confirmedFrame: number;
      readonly confirmedHash: number;
      readonly predictions?: number;
      readonly gameplayQuality?: GameplayQualitySummary;
    }
  | {
      readonly kind: 'confirmed-hash';
      readonly generation: number;
      readonly attemptId: number;
      readonly frame: number;
      readonly hash: number;
    }
  | { readonly kind: 'native-pause'; readonly generation: number; readonly pause: NativePause | null }
  | {
      readonly kind: 'frontier';
      readonly generation: number;
      readonly requestId: number;
      readonly departedSlot: number;
      readonly highestContiguousFrame: number;
    }
  | {
      readonly kind: 'seal-tail';
      readonly generation: number;
      readonly attemptId: number;
      readonly departedSlot: number;
      readonly sealFrame: number;
      readonly inputs: readonly (readonly [number, N64Input])[];
    }
  /** Non-fatal and throttled: first at 1000 ms of stall, then every 1000 ms. */
  | {
      readonly kind: 'stalled';
      readonly generation: number;
      readonly waitingSlots: readonly number[];
      readonly elapsedMs: number;
    }
  | { readonly kind: 'stall-cleared'; readonly generation: number }
  /** Fatal: the step loop has stopped. */
  | {
      readonly kind: 'error';
      readonly generation: number;
      readonly code: WorkerErrorCode;
      readonly message: string;
    }
  | ({
      readonly kind: 'resync-snapshot-exported';
      readonly frame: number;
      readonly snapshotBytes: ArrayBuffer | null;
    } & ResyncRpc)
  | {
      readonly kind: 'checkpoint-snapshot-exported';
      readonly generation: number;
      readonly requestId: string;
      readonly frame: number;
      readonly snapshotBytes: Uint8Array | null;
    }
  | ({ readonly kind: 'resync-snapshot-installed'; readonly frame: number; readonly ok: boolean } & ResyncRpc)
  | { readonly kind: 'render-hash'; readonly generation: number; readonly requestId: number; readonly hash: number }
  | {
      readonly kind: 'captured-frame';
      readonly generation: number;
      readonly requestId: number;
      readonly frame: number;
      readonly jpegBytes: ArrayBuffer | null;
    }
  | {
      readonly kind: 'session-save-read';
      readonly generation: number;
      readonly requestId: number;
      readonly saveBytes: ArrayBuffer | null;
    }
  | { readonly kind: 'stopped'; readonly generation: number; readonly contextLost: boolean };

/** Thin typed view of the `kn_host_rb_*` flat-scalar exports. */
export interface CoreBridge {
  /** `>= 0` ok, `-5` STALLED_EDGE, `-6` STALLED_TIMEOUT (C tick budget, not wall-clock), other `< 0` fatal. */
  step(input: N64Input): number;
  feed(slot: number, frame: number, input: N64Input): number;
  sealSlot?(slot: number, sealFrame: number): number;
  getHighestContiguous?(slot: number): number;
  rollbacks(): number;
  replayFrames?(): number;
  sampleConfirmedHash(frame: number): number;
}

export interface DriverHost {
  nowMs(): number;
  readLocalInput(): N64Input;
  sendLocalInput(p: LocalInputPacket): void;
  emitLocalInputRecord?(p: {
    readonly attemptId: number;
    readonly slot: number;
    readonly frame: number;
    readonly input: N64Input;
  }): void;
  /** Called after every successful step with the number of frames simulated so far (worker drains PCM here). */
  onStepped(simFrame: number): void;
  emitStats(s: {
    frame: number;
    rollbacks: number;
    fps: number;
    confirmedFrame: number;
    confirmedHash: number;
    predictions?: number;
    gameplayQuality?: GameplayQualitySummary;
  }): void;
  emitConfirmedHash?(attemptId: number, frame: number, hash: number): void;
  emitGapAsk?(p: { attemptId: number; targetSlot: number; fromFrame: number; toFrame: number }): void;
  emitStalled(waitingSlots: readonly number[], elapsedMs: number): void;
  emitStallCleared(): void;
  fail(code: 'stall-timeout' | 'classic-rollback-invariant' | 'step-failed', message: string): void;
}
