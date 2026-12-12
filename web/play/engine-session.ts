import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { computeActiveSlotMask } from '../workers/core-bindings.ts';
import { AttemptMaskRegistry, planEngineBoot } from './attempt-plan.ts';
import type { CoreBootParams } from './core-host.ts';
import { FutureInputBuffer, type BufferedRemoteInput } from './future-input-buffer.ts';
import type { LoadedRomRecord } from './rom-library.ts';

/** The subset of `CoreHost` the session drives (lets tests substitute a recording fake). */
export interface EngineHostPort {
  boot(params: CoreBootParams): Promise<void>;
  stop(): Promise<void>;
  postRemoteInput(slot: number, frame: number, input: N64Input): void;
  postStreamingInput?(slot: number, input: N64Input): void;
  postRemoteAck(slot: number, ackFrame: number): void;
  postSealSlot?(departedSlot: number, sealFrame: number): void;
  postDisconnectedSlots?(mask: number): void;
  postControllerMask?(mask: number): void;
  postGapAsk?(fromSlot: number, targetSlot: number, fromFrame: number, toFrame: number): void;
}

export interface EngineSessionOptions {
  readonly host: EngineHostPort;
  readonly inputSab: SharedArrayBuffer;
  readonly audioSab: SharedArrayBuffer;
  readonly soloRequested: boolean;
  readonly getLocalSlot: () => number | null;
  readonly getNeuralConfig?: () => { readonly enabled: boolean; readonly modelB64: string | null };
  /** Resolves the AudioContext sample rate; may reject (video/emulation continue at 48 kHz). */
  readonly ensureAudioStarted: () => Promise<number>;
  readonly onSpectating: (attemptId: number) => void;
  readonly onStreamingGuest?: ((attemptId: number, localSlot: number, hostSlot: number) => void) | undefined;
  /** Human-readable reason; the engine did not start (or could not be stopped). */
  readonly onBootFailed: (message: string) => void;
  /** The room left `playing` and the engine of a netplay attempt was stopped. */
  readonly onTornDown: () => void;
}

export interface EngineBootInfo {
  readonly rom: LoadedRomRecord;
  readonly attemptId: number;
  readonly mode: CoreBootParams['mode'];
  readonly delayFrames: number;
  readonly activeSlotMask: number;
  readonly streamingHost?: boolean;
}

const MAX_PENDING_REMOTE_INPUTS = 8192;
const FALLBACK_SAMPLE_RATE = 48000;

/**
 * Decides when the emulator boots or stops. One booted engine serves exactly one attempt: a new attemptId
 * with a ROM loaded boots a FRESH Worker + canvas (never a reconfigure), and a room view that is no longer
 * `playing` tears down a netplay engine so the ROM overlay can return. The participating-slot mask of each
 * attempt is frozen the first time the attempt is seen (see `AttemptMaskRegistry`). Once `dispose()` has run
 * the session is inert: a ROM load that was still in flight cannot boot a Worker nobody will stop.
 */
export class EngineSession {
  private readonly opts: EngineSessionOptions;
  private readonly masks = new AttemptMaskRegistry();
  private loadedRom: LoadedRomRecord | null = null;
  private latestView: RoomView | null = null;
  private engineAttemptId: number | null = null;
  private bootInfo: EngineBootInfo | null = null;
  private bootSeq = 0;
  private bootInFlight = false;
  private disposed = false;
  private highestBooted = -1;
  private abortedAttemptId: number | null = null;
  private pending: BufferedRemoteInput[] = [];
  private readonly pendingStreaming = new Map<number, N64Input>();
  private readonly future = new FutureInputBuffer();
  private readonly sealedSeatsSent = new Map<number, number>();
  private lastDisconnectedMask = -1;
  private lastControllerMask = -1;

  constructor(opts: EngineSessionOptions) {
    this.opts = opts;
  }

  getRom(): LoadedRomRecord | null {
    return this.loadedRom;
  }

  getBootInfo(): EngineBootInfo | null {
    return this.bootInfo;
  }

  /** Attempt of the engine that is booted or booting (0 = local solo), or null when none. */
  getEngineAttemptId(): number | null {
    return this.engineAttemptId;
  }

  /** Remember the ROM and boot it for whatever the room is doing right now. */
  setRom(rom: LoadedRomRecord): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.loadedRom = rom;
    return this.guarded(this.boot());
  }

  applyRoomView(view: RoomView): void {
    if (this.disposed) return;
    this.latestView = view;
    this.masks.observe(view);
    if (this.opts.soloRequested) return;
    const engine = this.engineAttemptId;
    if (view.state !== 'playing') {
      this.abortedAttemptId = null;
      if (engine !== null && engine > 0) void this.guarded(this.teardown());
      return;
    }
    if (this.abortedAttemptId !== null && view.attemptId <= this.abortedAttemptId) {
      return;
    }
    this.abortedAttemptId = null;
    const streamingNonHost =
      Boolean(this.opts.onStreamingGuest) &&
      view.mode === 'streaming' &&
      (view.matchHostSlot === null || this.opts.getLocalSlot() !== view.matchHostSlot);
    if ((this.loadedRom || streamingNonHost) && (engine === null || view.attemptId > engine)) {
      void this.guarded(this.boot());
      return;
    }
    if (engine === view.attemptId) {
      this.syncSealedSeats(view);
      this.syncDisconnectedSlots(view);
    }
  }

  /**
   * Inputs of the booted attempt are forwarded (queued while its Worker is still being created); inputs of an
   * attempt this client has not adopted yet are held for it, and stale ones are dropped.
   */
  routeRemoteInput(attemptId: number, slot: number, frame: number, input: N64Input): void {
    if (this.disposed) return;
    if (attemptId !== this.engineAttemptId) {
      if (attemptId > 0 && attemptId > Math.max(this.engineAttemptId ?? -1, this.highestBooted)) {
        this.future.add(attemptId, slot, frame, input);
      }
      return;
    }
    if (this.bootInFlight) {
      if (this.pending.length < MAX_PENDING_REMOTE_INPUTS) this.pending.push({ slot, frame, input });
      return;
    }
    this.opts.host.postRemoteInput(slot, frame, input);
  }

  isStreamingHost(): boolean {
    if (this.bootInfo?.streamingHost) return true;
    const v = this.latestView;
    return v?.mode === 'streaming' && v.matchHostSlot !== null && this.opts.getLocalSlot() === v.matchHostSlot;
  }

  routeStreamingInput(attemptId: number, slot: number, input: N64Input): void {
    if (this.disposed) return;
    if (attemptId !== this.engineAttemptId) {
      if (attemptId > 0 && attemptId === this.latestView?.attemptId && this.isStreamingHost()) {
        this.pendingStreaming.set(slot, input);
      }
      return;
    }
    if (this.bootInFlight) this.pendingStreaming.set(slot, input);
    else this.opts.host.postStreamingInput?.(slot, input);
  }

  /** A remote peer's ack for the booted attempt; acks that would precede the Worker carry no news and are dropped. */
  routeRemoteAck(attemptId: number, slot: number, ackFrame: number): void {
    if (this.disposed || this.bootInFlight || attemptId !== this.engineAttemptId) return;
    this.opts.host.postRemoteAck(slot, ackFrame);
  }

  routeGapAsk(attemptId: number, fromSlot: number, targetSlot: number, fromFrame: number, toFrame: number): void {
    if (this.disposed || this.bootInFlight || attemptId !== this.engineAttemptId) return;
    this.opts.host.postGapAsk?.(fromSlot, targetSlot, fromFrame, toFrame);
  }

  /** Drops buffered pre-resync remote inputs on paused resync completion. */
  clearRemoteInputs(): void {
    this.pending = [];
    this.pendingStreaming.clear();
    this.future.clear();
  }

  /** Stops any stalled/failed worker cleanly while preserving the loaded ROM so the user can retry. */
  async abortAttempt(): Promise<void> {
    if (this.disposed) return;
    const aborted = this.engineAttemptId ?? this.latestView?.attemptId ?? null;
    if (aborted !== null && aborted > 0) {
      this.abortedAttemptId = Math.max(this.abortedAttemptId ?? 0, aborted);
    }
    this.bootSeq += 1;
    this.engineAttemptId = null;
    this.bootInfo = null;
    this.bootInFlight = false;
    this.pending = [];
    this.pendingStreaming.clear();
    this.sealedSeatsSent.clear();
    this.lastDisconnectedMask = -1;
    this.lastControllerMask = -1;
    await this.opts.host.stop();
  }

  /** Re-boots the loaded ROM for the current active attempt or solo session after a stall recovery. */
  retryBoot(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.abortedAttemptId = null;
    this.engineAttemptId = null;
    this.bootInfo = null;
    this.bootInFlight = false;
    this.pending = [];
    this.pendingStreaming.clear();
    return this.guarded(this.boot());
  }

  dispose(): void {
    this.disposed = true;
    this.bootSeq += 1;
    this.engineAttemptId = null;
    this.bootInFlight = false;
    this.pending = [];
    this.pendingStreaming.clear();
    this.future.clear();
    this.sealedSeatsSent.clear();
    this.lastDisconnectedMask = -1;
    this.lastControllerMask = -1;
    void this.opts.host.stop().catch(() => {
      // Teardown during page unload is best-effort.
    });
  }

  private async guarded(task: Promise<void>): Promise<void> {
    try {
      await task;
    } catch (err) {
      this.opts.onBootFailed(err instanceof Error ? err.message : String(err));
    }
  }

  private async boot(): Promise<void> {
    const rom = this.loadedRom;
    const view = this.latestView;
    if (
      !this.opts.soloRequested &&
      view?.state === 'playing' &&
      this.abortedAttemptId !== null &&
      view.attemptId <= this.abortedAttemptId
    ) {
      return;
    }
    const plan = planEngineBoot({
      view,
      soloRequested: this.opts.soloRequested,
      localSlot: this.opts.getLocalSlot(),
      frozenMask: view ? this.masks.get(view.attemptId) : undefined,
      streamingGuestEnabled: Boolean(this.opts.onStreamingGuest),
    });
    if (plan.kind === 'idle') return;
    if (plan.kind === 'boot' && !rom) return;
    // Never simulate a different game than the room's attempt: refuse, say which ROM is expected, and let the next
    // ROM load (or RoomView) retry. Nothing below runs, so no attempt is adopted and no engine state changes.
    if (plan.kind === 'boot' && rom && plan.attemptId > 0 && view?.romSha256 != null && view.romSha256 !== rom.sha256) {
      this.opts.onBootFailed(
        `This match uses ROM ${view.romSha256}, but the loaded ${rom.name} is ${rom.sha256}. Load the matching ROM.`,
      );
      return;
    }
    const seq = ++this.bootSeq;
    this.sealedSeatsSent.clear();
    this.lastDisconnectedMask = -1;
    this.lastControllerMask = -1;
    // Inputs that arrived before this attempt was adopted seed its queue; older attempts can never boot again.
    this.pending = plan.kind !== 'boot' ? [] : this.future.take(plan.attemptId);
    this.future.discardThrough(plan.attemptId);
    this.highestBooted = Math.max(this.highestBooted, plan.attemptId);
    this.engineAttemptId = plan.attemptId;
    if (plan.kind !== 'boot') {
      this.bootInFlight = false;
      this.bootInfo = null;
      await this.opts.host.stop();
      if (seq === this.bootSeq) {
        if (plan.kind === 'stream-guest') {
          this.opts.onStreamingGuest?.(plan.attemptId, plan.localSlot, plan.hostSlot);
        } else {
          this.opts.onSpectating(plan.attemptId);
        }
      }
      return;
    }
    // From here until the Worker exists, remote inputs for this attempt are buffered, not dropped.
    this.bootInFlight = true;
    let audioSampleRate = FALLBACK_SAMPLE_RATE;
    try {
      audioSampleRate = await this.opts.ensureAudioStarted();
    } catch {
      // Keep video/emulation running even if the browser blocks the AudioContext before a gesture.
    }
    if (seq !== this.bootSeq || !rom) return;
    const romBuffer = new ArrayBuffer(rom.bytes.byteLength);
    new Uint8Array(romBuffer).set(rom.bytes);
    const neural = this.opts.getNeuralConfig?.();
    const baseCore: CoreBootParams = {
      inputSab: this.opts.inputSab,
      audioSab: this.opts.audioSab,
      audioSampleRate,
      romBuffer,
      romSha256: rom.sha256,
      attemptId: plan.attemptId,
      localSlot: plan.localSlot,
      activeSlotMask: plan.activeSlotMask,
      delayFrames: plan.delayFrames,
      mode: plan.mode,
    };
    const baseParams: CoreBootParams = plan.streamingHost ? { ...baseCore, streamingHost: true } : baseCore;
    const params: CoreBootParams = neural
      ? neural.modelB64
        ? { ...baseParams, neuralEnabled: neural.enabled, neuralModelB64: neural.modelB64 }
        : { ...baseParams, neuralEnabled: neural.enabled }
      : baseParams;
    const baseInfo: EngineBootInfo = {
      rom,
      attemptId: plan.attemptId,
      mode: plan.mode,
      delayFrames: plan.delayFrames,
      activeSlotMask: plan.activeSlotMask,
    };
    this.bootInfo = plan.streamingHost ? { ...baseInfo, streamingHost: true } : baseInfo;
    this.lastControllerMask = plan.activeSlotMask & 0x0f;
    try {
      await this.opts.host.boot(params);
    } catch (err) {
      if (seq === this.bootSeq) {
        // Keep engineAttemptId so the same attempt is not retried on every RoomView; reloading the ROM retries.
        this.bootInFlight = false;
        this.pending = [];
        this.opts.onBootFailed(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (seq !== this.bootSeq) return;
    this.bootInFlight = false;
    const queued = this.pending;
    this.pending = [];
    for (const q of queued) this.opts.host.postRemoteInput(q.slot, q.frame, q.input);
    for (const [s, inp] of this.pendingStreaming) this.opts.host.postStreamingInput?.(s, inp);
    this.pendingStreaming.clear();
    if (this.latestView) {
      this.syncSealedSeats(this.latestView);
      this.syncDisconnectedSlots(this.latestView);
    }
  }

  private syncSealedSeats(view: RoomView): void {
    if (this.bootInFlight || view.state !== 'playing' || view.attemptId !== this.engineAttemptId) return;
    const localSlot = this.opts.getLocalSlot();
    const pendingSeals: Array<{ readonly slot: number; readonly sealedAtFrame: number }> = [];
    for (const seat of view.seats) {
      if (seat.sealedAtFrame === null || seat.slot === localSlot) continue;
      if (this.sealedSeatsSent.get(seat.slot) === seat.sealedAtFrame) continue;
      this.sealedSeatsSent.set(seat.slot, seat.sealedAtFrame);
      pendingSeals.push({ slot: seat.slot, sealedAtFrame: seat.sealedAtFrame });
    }
    if (pendingSeals.length === 0) return;
    const baseMask = this.bootInfo?.activeSlotMask ?? 0;
    const unsealedSlots: number[] = [];
    for (const seat of view.seats) {
      if ((baseMask & (1 << seat.slot)) !== 0 && seat.pid !== null && seat.sealedAtFrame === null) {
        unsealedSlots.push(seat.slot);
      }
    }
    const mask = computeActiveSlotMask(unsealedSlots);
    if (mask !== this.lastControllerMask) {
      this.lastControllerMask = mask;
      this.opts.host.postControllerMask?.(mask);
    }
    for (const s of pendingSeals) {
      this.opts.host.postSealSlot?.(s.slot, s.sealedAtFrame);
    }
  }

  private syncDisconnectedSlots(view: RoomView): void {
    if (this.bootInFlight || view.state !== 'playing' || view.attemptId !== this.engineAttemptId) return;
    const localSlot = this.opts.getLocalSlot();
    let mask = 0;
    for (const seat of view.seats) {
      if (seat.pid !== null && !seat.connected && seat.sealedAtFrame === null && seat.slot !== localSlot) {
        mask |= 1 << seat.slot;
      }
    }
    if (mask === this.lastDisconnectedMask) return;
    this.lastDisconnectedMask = mask;
    this.opts.host.postDisconnectedSlots?.(mask);
  }

  private async teardown(): Promise<void> {
    const seq = ++this.bootSeq;
    this.engineAttemptId = null;
    this.bootInfo = null;
    this.bootInFlight = false;
    this.pending = [];
    this.pendingStreaming.clear();
    this.sealedSeatsSent.clear();
    this.lastDisconnectedMask = -1;
    this.lastControllerMask = -1;
    await this.opts.host.stop();
    if (seq === this.bootSeq) this.opts.onTornDown();
  }
}
