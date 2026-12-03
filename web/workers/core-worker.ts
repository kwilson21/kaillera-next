import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { SabAudioRing } from '../audio/sab-audio-ring.ts';
import { RingSeekLab, type SeekLabEntry } from '../demo/seek-lab.ts';
import { RollbackTimelineBuffer, type TimelinePoint } from '../demo/timeline.ts';
import { InputSabReader } from '../input/input-sab.ts';
import {
  RollbackSession,
  type DesyncNotice,
  type RollbackSessionConfig,
  type RollbackStats,
  type SimulationCore,
  type TickAction,
} from '../netcode/rollback-session.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import { MonotonicFrameClock, type FrameClockSnapshot } from './frame-clock.ts';

export type VideoStreamStrategy = 'offscreen-direct' | 'fallback-main-blit';

export interface VideoCaptureCapabilities {
  readonly hasOffscreenCanvas: boolean;
  readonly supportsTransferControlToOffscreen: boolean;
  readonly supportsCanvasCaptureStream: boolean;
  readonly offscreenCaptureProducesVideoFrames: boolean;
}

/**
 * G11 video stream strategy resolver:
 * Uses direct OffscreenCanvas WebGL2 rendering when captureStream produces live video frames,
 * otherwise routes presentation through a small main-thread blit canvas (<1.5 ms p95 overhead).
 */
export function resolveVideoStreamStrategy(caps: VideoCaptureCapabilities): VideoStreamStrategy {
  if (
    caps.hasOffscreenCanvas &&
    caps.supportsTransferControlToOffscreen &&
    caps.supportsCanvasCaptureStream &&
    caps.offscreenCaptureProducesVideoFrames
  ) {
    return 'offscreen-direct';
  }
  return 'fallback-main-blit';
}

export interface CoreWorkerMetrics {
  readonly frame: number;
  readonly confirmedFrame: number;
  readonly attemptId: number;
  readonly clock: FrameClockSnapshot;
  readonly rollback: RollbackStats;
  readonly audioUnderruns: number;
  readonly audioOverruns: number;
  readonly audioBufferedFrames: number;
}

export type CoreWorkerRequest =
  | { readonly kind: 'start'; readonly nowMs: number }
  | { readonly kind: 'pause' }
  | { readonly kind: 'wake'; readonly nowMs: number }
  | { readonly kind: 'seek-ring'; readonly frame: number }
  | { readonly kind: 'inspect-ring' }
  | { readonly kind: 'inspect-timeline' }
  | { readonly kind: 'flush-audio' }
  | { readonly kind: 'dispose' };

export type CoreWorkerEvent =
  | {
      readonly kind: 'tick';
      readonly frame: number;
      readonly action: TickAction;
      readonly stepsExecuted: number;
      readonly metrics: CoreWorkerMetrics;
    }
  | { readonly kind: 'desync'; readonly notice: DesyncNotice }
  | { readonly kind: 'ring-entries'; readonly entries: readonly SeekLabEntry[] }
  | { readonly kind: 'seek-result'; readonly frame: number; readonly ok: boolean }
  | { readonly kind: 'timeline'; readonly points: readonly TimelinePoint[] }
  | { readonly kind: 'error'; readonly message: string };

export interface CoreWorkerAudioSource {
  drainInterleavedPcm(): Float32Array | null;
}

export interface CoreWorkerDeps {
  readonly core: SimulationCore;
  readonly transport: TransportAdapter;
  readonly sessionConfig: Omit<RollbackSessionConfig, 'onDesyncNotice'>;
  readonly inputSab: SharedArrayBuffer;
  readonly audioSab: SharedArrayBuffer;
  readonly audioSource?: CoreWorkerAudioSource;
  readonly timelineCapacity?: number;
  readonly emit: (event: CoreWorkerEvent) => void;
}

/**
 * D12 Worker-Owned Emulation & Rollback Controller.
 * Owns the 60 Hz MonotonicFrameClock, reads local input from the Input SAB,
 * drives RollbackSession + SimulationCore, suppresses audio during rollback replay,
 * and pushes forward PCM directly into the SPSC Audio SAB ring.
 */
export class CoreWorkerController {
  private readonly core: SimulationCore;
  private readonly session: RollbackSession;
  private readonly inputReader: InputSabReader;
  private readonly audioRing: SabAudioRing;
  private readonly audioSource: CoreWorkerAudioSource | undefined;
  private readonly clock = new MonotonicFrameClock();
  private readonly seekLab: RingSeekLab;
  private readonly timeline: RollbackTimelineBuffer;
  private readonly emit: (event: CoreWorkerEvent) => void;

  private running = false;
  private disposed = false;
  private seekedInspectOnly = false;
  private pendingStalledInput: N64Input | null = null;
  private lastAuthoredInputFrame: number;

  constructor(deps: CoreWorkerDeps) {
    this.core = deps.core;
    this.inputReader = new InputSabReader(deps.inputSab);
    this.audioRing = new SabAudioRing(deps.audioSab);
    this.audioSource = deps.audioSource;
    this.emit = deps.emit;

    this.session = new RollbackSession(deps.core, deps.transport, {
      ...deps.sessionConfig,
      onDesyncNotice: (notice) => {
        this.emit({ kind: 'desync', notice });
      },
    });
    this.lastAuthoredInputFrame = this.session.delay - 1;
    this.seekLab = new RingSeekLab(this.session);
    this.timeline = new RollbackTimelineBuffer(deps.timelineCapacity ?? 300);
  }

  handleMessage(msg: CoreWorkerRequest): void {
    if (this.disposed && msg.kind !== 'dispose') {
      this.emit({ kind: 'error', message: 'CoreWorkerController already disposed' });
      return;
    }

    switch (msg.kind) {
      case 'start':
        if (this.seekedInspectOnly) {
          this.emit({
            kind: 'error',
            message: 'Cannot resume live stepping after ring seek without re-admission',
          });
          return;
        }
        this.running = true;
        this.clock.reset(msg.nowMs);
        break;
      case 'pause':
        this.running = false;
        break;
      case 'wake':
        this.handleWake(msg.nowMs);
        break;
      case 'inspect-ring':
        this.emit({ kind: 'ring-entries', entries: this.seekLab.listAvailableFrames() });
        break;
      case 'inspect-timeline':
        this.emit({ kind: 'timeline', points: this.timeline.getPoints() });
        break;
      case 'seek-ring':
        this.handleSeekRing(msg.frame);
        break;
      case 'flush-audio':
        this.audioRing.flush();
        break;
      case 'dispose':
        this.dispose();
        break;
    }
  }

  getMetrics(): CoreWorkerMetrics {
    const audio = this.audioRing.getStats();
    return {
      frame: this.core.getFrame(),
      confirmedFrame: this.session.tracker.getLocalConfirmedFrame(),
      attemptId: this.session.attemptId,
      clock: this.clock.getSnapshot(),
      rollback: { ...this.session.stats },
      audioUnderruns: audio.underruns,
      audioOverruns: audio.overruns,
      audioBufferedFrames: audio.bufferedFrames,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    this.audioRing.flush();
    this.session.destroy();
  }

  private handleWake(nowMs: number): void {
    if (!this.running) return;
    const dueSteps = this.clock.advance(nowMs);
    if (dueSteps === 0) return;

    let lastAction: TickAction = 'stepped';
    let executed = 0;

    for (let i = 0; i < dueSteps; i += 1) {
      const prevReplays = this.session.stats.replayFrames;
      const freshInput = this.inputReader.consumeForward();
      const localInput: N64Input = this.pendingStalledInput
        ? {
            buttons: (freshInput.buttons | this.pendingStalledInput.buttons) & 0xffff,
            lx: freshInput.lx,
            ly: freshInput.ly,
            cx: freshInput.cx,
            cy: freshInput.cy,
          }
        : freshInput;

      const inputFrame = this.core.getFrame() + this.session.delay;
      const willAuthorInput = inputFrame > this.lastAuthoredInputFrame;
      const action = this.session.tick(localInput, nowMs);
      lastAction = action;
      executed += 1;

      const stepped = action === 'stepped' || action === 'replayed-and-stepped';
      if (willAuthorInput) {
        this.lastAuthoredInputFrame = inputFrame;
        this.pendingStalledInput = null;
      } else {
        // Retain latched button presses until RollbackSession actually authors a new input frame.
        this.pendingStalledInput = localInput;
      }

      const replayDelta = this.session.stats.replayFrames - prevReplays;
      const frame = this.core.getFrame();
      this.seekLab.recordFrame(frame);
      this.timeline.push({ frame, action, rollbackDepth: replayDelta });

      // D12: suppress audio writes during replay; push forward PCM directly to SAB ring.
      if (this.audioSource && stepped) {
        const pcm = this.audioSource.drainInterleavedPcm();
        if (pcm && pcm.length > 0) {
          this.audioRing.writeInterleaved(pcm, false);
        }
      }

      if (!stepped) {
        break;
      }
    }

    this.emit({
      kind: 'tick',
      frame: this.core.getFrame(),
      action: lastAction,
      stepsExecuted: executed,
      metrics: this.getMetrics(),
    });
  }

  private handleSeekRing(frame: number): void {
    const snap = this.seekLab.getSnapshot(frame);
    if (!snap) {
      this.emit({ kind: 'seek-result', frame, ok: false });
      return;
    }
    this.running = false;
    this.seekedInspectOnly = true;
    this.pendingStalledInput = null;
    this.audioRing.flush();
    this.core.loadSnapshot(snap.bytes, snap.frame);
    this.emit({ kind: 'seek-result', frame: snap.frame, ok: true });
  }
}
