import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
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
  postGapAsk?(fromSlot: number, targetSlot: number, fromFrame: number, toFrame: number): void;
  exportCheckpointSnapshot?(timeoutMs?: number): Promise<{ frame: number; snapshotBytes: Uint8Array | null }>;
  installResyncSnapshot?(targetFrame: number, bytes: Uint8Array, ms?: number): Promise<boolean>;
  resume?(): void;
  isRunning?(): boolean;
}

export interface EngineSessionOptions {
  readonly host: EngineHostPort;
  readonly inputSab: SharedArrayBuffer;
  readonly audioSab: SharedArrayBuffer;
  readonly soloRequested: boolean;
  readonly getLocalSlot: () => number | null;
  readonly getResFactor?: ((streamingHost: boolean) => 1 | 2 | 3 | 4) | undefined;
  readonly getNeuralConfig?: () => { readonly enabled: boolean; readonly modelB64: string | null };
  /** Resolves the AudioContext sample rate; may reject (video/emulation continue at 48 kHz). */
  readonly ensureAudioStarted: () => Promise<number>;
  readonly onSpectating: (attemptId: number) => void;
  readonly onStreamingGuest?: ((attemptId: number, localSlot: number, hostSlot: number) => void) | undefined;
  /** Human-readable reason; the engine did not start (or could not be stopped). */
  readonly onBootFailed: (message: string) => void;
  /** The room left `playing` and the engine of a netplay attempt was stopped. */
  readonly onTornDown: () => void;
  readonly deferRestoreUntilReady?: boolean | undefined;
  readonly pushHostSnapshot?: ((frame: number, snapshotBytes: Uint8Array) => Promise<boolean>) | undefined;
}

export interface EngineBootInfo {
  readonly rom: LoadedRomRecord;
  readonly attemptId: number;
  readonly mode: CoreBootParams['mode'];
  readonly delayFrames: number;
  readonly activeSlotMask: number;
  readonly streamingHost?: boolean;
}

type PendingRestore = { readonly frame: number; readonly snapshotBytes: Uint8Array; readonly romSha256: string | null };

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
  private teardownPromise: Promise<void> | null = null;
  private awaitingTeardown = false;
  private pending: BufferedRemoteInput[] = [];
  private readonly pendingStreaming = new Map<number, N64Input>();
  private readonly future = new FutureInputBuffer();
  private readonly sealedSeatsSent = new Map<number, number>();
  private lastDisconnectedMask = -1;
  private coreReady = false;
  private pendingRestoreSnapshot: PendingRestore | null = null;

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
    if (this.pendingRestoreSnapshot?.romSha256 && rom.sha256 !== this.pendingRestoreSnapshot.romSha256) {
      this.pendingRestoreSnapshot = null;
    }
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

  exportCheckpointSnapshot(timeoutMs = 5000): Promise<{ frame: number; snapshotBytes: Uint8Array | null }> {
    const fn = this.opts.host.exportCheckpointSnapshot;
    if (this.disposed || this.bootInFlight || this.engineAttemptId === null || !fn) {
      return Promise.resolve({ frame: -1, snapshotBytes: null });
    }
    return fn.call(this.opts.host, timeoutMs);
  }

  async restoreMatchSnapshot(frame: number, bytes: Uint8Array, expectedRomSha256?: string | null): Promise<boolean> {
    if (this.disposed || !Number.isInteger(frame) || frame < 0 || bytes.byteLength === 0) return false;
    const snap: PendingRestore = { frame, snapshotBytes: new Uint8Array(bytes), romSha256: expectedRomSha256 ?? null };
    const ready = !this.opts.deferRestoreUntilReady || this.coreReady;
    const running =
      !this.bootInFlight && this.engineAttemptId !== null && ready && (this.opts.host.isRunning?.() ?? true);
    return running ? this.applyRestoreSnapshot(snap) : ((this.pendingRestoreSnapshot = snap), true);
  }

  hasPendingRestore = (): boolean => this.pendingRestoreSnapshot !== null;

  async notifyCoreReady(): Promise<boolean> {
    if (this.disposed) return false;
    this.coreReady = true;
    if (this.bootInFlight || this.engineAttemptId === null) return false;
    return this.flushPendingRestore();
  }

  /** Stops any stalled/failed worker cleanly while preserving the loaded ROM so the user can retry. */
  async abortAttempt(): Promise<void> {
    if (this.disposed) return;
    const aborted = this.engineAttemptId ?? this.latestView?.attemptId ?? null;
    if (aborted !== null && aborted > 0) {
      this.abortedAttemptId = Math.max(this.abortedAttemptId ?? 0, aborted);
    }
    this.bootSeq += 1;
    this.coreReady = false;
    this.pendingRestoreSnapshot = null;
    this.engineAttemptId = null;
    this.bootInfo = null;
    this.bootInFlight = false;
    this.pending = [];
    this.pendingStreaming.clear();
    this.sealedSeatsSent.clear();
    this.lastDisconnectedMask = -1;
    if (this.teardownPromise) await this.teardownPromise.catch(() => {});
    await this.opts.host.stop();
  }

  /** Re-boots the loaded ROM for the current active attempt or solo session after a stall recovery. */
  retryBoot(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.abortedAttemptId = null;
    this.coreReady = false;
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
    this.coreReady = false;
    this.pendingRestoreSnapshot = null;
    this.engineAttemptId = null;
    this.bootInFlight = false;
    this.pending = [];
    this.pendingStreaming.clear();
    this.future.clear();
    this.sealedSeatsSent.clear();
    this.lastDisconnectedMask = -1;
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
    if (this.teardownPromise) {
      if (this.awaitingTeardown) return;
      this.awaitingTeardown = true;
      try {
        while (this.teardownPromise) {
          await this.teardownPromise.catch(() => {});
          if (this.disposed) return;
        }
      } finally {
        this.awaitingTeardown = false;
      }
    }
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
    this.coreReady = false;
    if (plan.kind !== 'boot' || (this.engineAttemptId !== null && plan.attemptId !== this.engineAttemptId)) {
      this.pendingRestoreSnapshot = null;
    }
    this.sealedSeatsSent.clear();
    this.lastDisconnectedMask = -1;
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
      resFactor: this.opts.getResFactor?.(Boolean(plan.streamingHost)) ?? 1,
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
    if ((!this.opts.deferRestoreUntilReady || this.coreReady) && this.pendingRestoreSnapshot) {
      void this.flushPendingRestore();
    }
  }

  private async flushPendingRestore(): Promise<boolean> {
    const pending = this.pendingRestoreSnapshot;
    if (!pending) return false;
    this.pendingRestoreSnapshot = null;
    return this.applyRestoreSnapshot(pending);
  }

  private isHostOrOwner(): boolean {
    const [view, slot] = [this.latestView, this.opts.getLocalSlot()];
    if (!view || view.state !== 'playing' || slot === null) return false;
    const localPid = view.seats.find((s) => s.slot === slot)?.pid ?? null;
    return slot === view.matchHostSlot || (localPid !== null && localPid === view.roomOwnerId);
  }

  private async applyRestoreSnapshot(snap: PendingRestore): Promise<boolean> {
    if (this.disposed || this.bootInFlight || this.engineAttemptId === null) return false;
    if (snap.romSha256 && this.loadedRom?.sha256 !== snap.romSha256) return false;
    if (!this.opts.soloRequested && !this.isHostOrOwner()) return false;
    const unsealed = (this.latestView?.seats ?? []).filter((s) => s.pid !== null && s.sealedAtFrame === null).length;
    const multi = !this.opts.soloRequested && this.latestView?.mode !== 'streaming' && unsealed > 1;
    try {
      if (multi)
        return this.opts.pushHostSnapshot ? await this.opts.pushHostSnapshot(snap.frame, snap.snapshotBytes) : false;
      if (!this.opts.host.installResyncSnapshot) return false;
      const ok = await this.opts.host.installResyncSnapshot(snap.frame, snap.snapshotBytes);
      if (ok) this.opts.host.resume?.();
      else if (this.opts.host.isRunning?.() ?? true) this.opts.host.resume?.();
      return ok;
    } catch {
      if (!multi && (this.opts.host.isRunning?.() ?? true)) this.opts.host.resume?.();
      return false;
    }
  }

  private syncSealedSeats(view: RoomView): void {
    if (this.bootInFlight || view.state !== 'playing' || view.attemptId !== this.engineAttemptId) return;
    const localSlot = this.opts.getLocalSlot();
    for (const seat of view.seats) {
      if (seat.sealedAtFrame === null || seat.slot === localSlot) continue;
      if (this.sealedSeatsSent.get(seat.slot) === seat.sealedAtFrame) continue;
      this.sealedSeatsSent.set(seat.slot, seat.sealedAtFrame);
      this.opts.host.postSealSlot?.(seat.slot, seat.sealedAtFrame);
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

  private teardown(): Promise<void> {
    if (this.teardownPromise) return this.teardownPromise;
    const seq = ++this.bootSeq;
    this.coreReady = false;
    this.pendingRestoreSnapshot = null;
    this.engineAttemptId = null;
    this.bootInfo = null;
    this.bootInFlight = false;
    this.pending = [];
    this.pendingStreaming.clear();
    this.sealedSeatsSent.clear();
    this.lastDisconnectedMask = -1;
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        await this.opts.host.stop();
      } finally {
        if (this.teardownPromise === run) this.teardownPromise = null;
      }
      if (seq === this.bootSeq && !this.disposed && this.latestView?.state !== 'playing') {
        this.opts.onTornDown();
      }
    })();
    this.teardownPromise = run;
    return run;
  }
}
