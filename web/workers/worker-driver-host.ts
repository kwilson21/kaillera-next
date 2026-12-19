import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { InputSabReader } from '../input/input-sab.ts';
import { GameplayQualityMeter, type GameplayQualitySummary } from '../netcode/gameplay-quality.ts';
import type { EngineDriver } from './engine-driver.ts';
import type { CoreBridge, DriverHost, WasmWorkerOutMessage } from './worker-protocol.ts';

export const MAX_EARLY_REMOTE_INPUTS = 8192;
export const MAX_EARLY_SEALS = 16;
export const SEAL_TAIL_CHUNK_MAX = 512;

export interface EarlyRemoteEntry {
  readonly slot: number;
  readonly startFrame: number;
  readonly frames: readonly N64Input[];
  readonly ackFrame?: number | undefined;
  readonly nackMask?: number | undefined;
}

export interface EarlySeal {
  readonly departedSlot: number;
  readonly sealFrame: number;
}

export interface WorkerDriverHostOptions {
  readonly generation: number;
  readonly input: InputSabReader;
  readonly drain: () => void;
  readonly onSteppedPostDrain: (generation: number, simFrame: number) => void;
  readonly post: (msg: WasmWorkerOutMessage) => void;
  readonly cancelTimer: () => void;
  readonly getGameplayQuality?: () => GameplayQualitySummary | undefined;
}

export interface StallWakeMutantOptions {
  readonly mutantSkipStallWake?: boolean;
}

/** Builds the `DriverHost` adapter wired to worker `postMessage` and SAB input reading. */
export function createDriverHost(opts: WorkerDriverHostOptions): DriverHost {
  const { generation: gen, input, drain, onSteppedPostDrain, post, cancelTimer } = opts;
  return {
    nowMs: () => performance.now(),
    readLocalInput: () => input.consumeForward(),
    sendLocalInput: (p) => {
      if (p.targetSlot !== undefined) return post({ kind: 'local-input', generation: gen, ...p });
      const msg: WasmWorkerOutMessage & { nackMask?: number | undefined } = {
        kind: 'local-input',
        generation: gen,
        attemptId: p.attemptId,
        slot: p.slot,
        startFrame: p.startFrame,
        ackFrame: p.ackFrame,
        frames: p.frames,
        ext: p.ext,
      };
      if (p.nackMask) msg.nackMask = p.nackMask;
      post(msg);
    },
    emitLocalInputRecord: (p) =>
      post({
        kind: 'local-input',
        generation: gen,
        attemptId: p.attemptId,
        slot: p.slot,
        startFrame: p.frame,
        ackFrame: 0,
        frames: [p.input],
        localOnly: true,
      }),
    onStepped: (simFrame) => {
      drain();
      onSteppedPostDrain(gen, simFrame);
    },
    emitStats: (s) => {
      const gameplayQuality = opts.getGameplayQuality?.();
      post(
        gameplayQuality
          ? { kind: 'stats', generation: gen, ...s, gameplayQuality }
          : { kind: 'stats', generation: gen, ...s },
      );
    },
    emitConfirmedHash: (attemptId, frame, hash) =>
      post({ kind: 'confirmed-hash', generation: gen, attemptId, frame, hash }),
    emitGapAsk: (p) => post({ kind: 'gap-ask', generation: gen, ...p }),
    emitStalled: (waitingSlots, elapsedMs) => post({ kind: 'stalled', generation: gen, waitingSlots, elapsedMs }),
    emitStallCleared: () => post({ kind: 'stall-cleared', generation: gen }),
    fail: (code, message) => {
      cancelTimer();
      post({ kind: 'error', generation: gen, code, message });
    },
  };
}

export interface MeteredCoreBridge {
  readonly bridge: CoreBridge;
  readonly meter: GameplayQualityMeter;
  readonly getCoreStallTicks: () => number;
}

/** Wraps a `CoreBridge` to record GQI v1 tick timings and replay steps without modifying `EngineDriver`. */
export function createMeteredCoreBridge(inner: CoreBridge, nowMs: () => number): MeteredCoreBridge {
  const meter = new GameplayQualityMeter(nowMs());
  let coreStallTicks = 0;
  let lastReplayFrames = inner.replayFrames ? inner.replayFrames() >>> 0 : 0;
  const hasReplayCount = typeof inner.replayFrames === 'function';
  if (!hasReplayCount) meter.markReplayUnavailable();
  const bridge: CoreBridge = {
    step(inp) {
      const t0 = nowMs();
      const rc = inner.step(inp);
      const t1 = nowMs();
      if (rc === -5 || rc === -6) {
        coreStallTicks += 1;
        meter.record({ path: 'stall' }, t1);
      } else if (rc >= 0) {
        meter.record({ path: 'normal', stepMs: Math.max(0, t1 - t0) }, t1);
        if (hasReplayCount) {
          const cur = inner.replayFrames!() >>> 0;
          const delta = cur >= lastReplayFrames ? cur - lastReplayFrames : 0;
          lastReplayFrames = cur;
          if (delta > 0) meter.record({ path: 'replay', replaySteps: delta }, t1);
        }
      }
      return rc;
    },
    feed: (slot, frame, inp) => inner.feed(slot, frame, inp),
    rollbacks: () => inner.rollbacks(),
    sampleConfirmedHash: (frame) => inner.sampleConfirmedHash(frame),
  };
  if (inner.sealSlot) bridge.sealSlot = (slot, sealFrame) => inner.sealSlot!(slot, sealFrame);
  if (inner.getHighestContiguous) bridge.getHighestContiguous = (slot) => inner.getHighestContiguous!(slot);
  if (inner.replayFrames) bridge.replayFrames = () => inner.replayFrames!();
  return { bridge, meter, getCoreStallTicks: () => coreStallTicks };
}

/** Applies a departed slot's seal frame, posts bounded pre-seal tail chunks, and wakes if unblocked. */
export function applySealAndPostTail(
  d: EngineDriver,
  gen: number,
  departedSlot: number,
  sealFrame: number,
  post: (msg: WasmWorkerOutMessage) => void,
  scheduleWake?: (ms: number) => void,
): void {
  const tail = d.applySealFrame(departedSlot, sealFrame);
  for (let i = 0; i < tail.length; i += SEAL_TAIL_CHUNK_MAX) {
    post({
      kind: 'seal-tail',
      generation: gen,
      attemptId: d.getAttemptId(),
      departedSlot,
      sealFrame,
      inputs: tail.slice(i, i + SEAL_TAIL_CHUNK_MAX),
    });
  }
  if (scheduleWake && d.consumeWakeReady()) scheduleWake(0);
}

/** Feeds a single remote input and triggers an immediate `0 ms` reschedule when it unblocks a stall. */
export function applyRemoteInputAndWake(
  driver: EngineDriver,
  slot: number,
  frame: number,
  input: N64Input,
  scheduleWake: (ms: number) => void,
  opts?: StallWakeMutantOptions,
): void {
  driver.feedRemote(slot, frame, input);
  if (opts?.mutantSkipStallWake !== true && driver.consumeWakeReady()) scheduleWake(0);
}

/** Atomically feeds a batched remote input packet + optional ack/nack and triggers `0 ms` wake if unblocked. */
export function applyRemoteBatchAndWake(
  driver: EngineDriver,
  slot: number,
  startFrame: number,
  frames: readonly N64Input[],
  ackFrame: number | undefined,
  scheduleWake: (ms: number) => void,
  opts?: StallWakeMutantOptions,
  nackMask?: number,
): void {
  driver.feedRemoteBatch(slot, startFrame, frames, ackFrame, nackMask);
  if (opts?.mutantSkipStallWake !== true && driver.consumeWakeReady()) scheduleWake(0);
}

/** Records a peer ack and triggers an immediate `0 ms` wake if it resolves a stalled driver. */
export function applyRemoteAckAndWake(
  driver: EngineDriver,
  slot: number,
  ackFrame: number,
  scheduleWake: (ms: number) => void,
  opts?: StallWakeMutantOptions,
): void {
  driver.noteRemoteAck(slot, ackFrame);
  if (opts?.mutantSkipStallWake !== true && driver.consumeWakeReady()) scheduleWake(0);
}

/** Samples a coarse FNV-1a hash over WebGL2 OffscreenCanvas RGBA pixels for visual parity probes. */
export function sampleCanvasRenderHash(canvas: OffscreenCanvas | null): number {
  if (!canvas || !canvas.width || !canvas.height) return 0;
  try {
    const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true });
    if (!gl || gl.isContextLost() || gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING)) return 0;
    const [w, h] = [gl.drawingBufferWidth, gl.drawingBufferHeight];
    if (!w || !h) return 0;
    const pixels = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    let hash = 2166136261;
    const step = Math.max(4, Math.floor(pixels.length / 4096) & ~3);
    for (let i = 0; i < pixels.length; i += step) {
      hash = Math.imul(hash ^ (pixels[i] ?? 0), 16777619) >>> 0;
    }
    return hash;
  } catch {
    return 0;
  }
}
