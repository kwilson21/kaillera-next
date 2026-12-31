import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { DesyncNotice } from '../netcode/rollback-types.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import { ControlTransferManager } from '../transport/control-transfer-manager.ts';
import type { ControlBufferPort, TransferEvent } from '../transport/control-transfer-policy.ts';
import { computeSha256Hex } from '../transport/resumable-transfer.ts';
import type { FrontierWaitHandle } from './core-host.ts';
import { isHostResyncMode, type HostResyncMode } from './host-settings.ts';
import type { MatchRecoveryPhase } from './notices-model.ts';
import { PLAY_IDS } from './play-ids.ts';

export type ResyncPhase = MatchRecoveryPhase | null;

export interface ResyncCoordinatorOptions {
  readonly transport: TransportAdapter;
  readonly core: {
    pause(): void;
    resume(): void;
    exportResyncSnapshot(f: number): Promise<{ readonly frame: number; readonly bytes: Uint8Array } | null>;
    installResyncSnapshot(f: number, b: Uint8Array): Promise<boolean>;
  };
  readonly getView: () => RoomView | null;
  readonly getLocalSlot: () => number | null;
  readonly getResyncMode: () => HostResyncMode;
  readonly getAttemptId?: () => number | null;
  readonly startWait?: (cb: () => void, ms: number) => FrontierWaitHandle;
  readonly onStatus?: (msg: string) => void;
  readonly onPauseStateChange?: (paused: boolean) => void;
  readonly onResyncPhaseChange?: ((phase: ResyncPhase) => void) | undefined;
  readonly onResyncCompleted?: (frame: number, resyncGen: number) => void;
  readonly onCommitTimeout?: () => void;
  readonly mutantSkipResyncPause?: boolean;
  readonly mutantSkipHostAuthCheck?: boolean;
}
type Session = {
  readonly attemptId: number;
  readonly resyncId: string;
  readonly targetFrame: number;
  wait: FrontierWaitHandle;
  readonly pending?: Set<number>;
  readonly targets?: readonly number[];
  readonly sent?: Set<number>;
  readonly hostSlot?: number;
  readonly transferId?: string;
  payload?: Uint8Array;
  readySent?: boolean;
};

const inAttempt = (v: RoomView, slot: number): boolean => !v.attemptSlots?.length || v.attemptSlots.includes(slot);
const seatUnsealed = (s: RoomView['seats'][number]): boolean => Boolean(s.pid && s.sealedAtFrame === null);
const seatReady = (s: RoomView['seats'][number]): boolean => seatUnsealed(s) && s.connected;
const hasPeerReconnecting = (v: RoomView | null, host: number): boolean =>
  Boolean(v?.seats.some((s) => s.slot !== host && inAttempt(v, s.slot) && seatUnsealed(s) && !s.connected));
const readyTargets = (v: RoomView | null, host: number): number[] =>
  v ? v.seats.flatMap((s) => (s.slot !== host && inAttempt(v, s.slot) && seatReady(s) ? [s.slot] : [])) : [];

export class ResyncCoordinator {
  private readonly o: ResyncCoordinatorOptions;
  private readonly xfer: ControlTransferManager;
  private readonly unsub: () => void;
  private pump: ReturnType<typeof setInterval> | null = null;
  private host: Session | null = null;
  private guest: Session | null = null;
  private preparing = false;
  private prepSeq = 0;
  private committing = false;
  private seq = 0;
  private resyncGen = 0;
  private completedResyncCount = 0;
  private disposed = false;
  private lastDesyncFrame: number | null = null;
  private lastAttempt: number | null = null;
  private phase: ResyncPhase = null;

  constructor(o: ResyncCoordinatorOptions) {
    this.o = o;
    // SAFETY: Optional runtime check for SFU transports exposing WebRTC DataChannel backpressure telemetry.
    const c = o.transport as TransportAdapter & Partial<ControlBufferPort>;
    const okMon = typeof c.getControlBufferedAmount === 'function' && typeof c.onControlBufferLow === 'function';
    this.xfer = new ControlTransferManager({
      transport: o.transport,
      nowMs: () => Date.now(),
      stallDeadlineMs: 10_000,
      onEvent: (ev: TransferEvent) => this.onTransfer(ev),
      buffer: {
        getControlBufferedAmount: () => c.getControlBufferedAmount?.() ?? 0,
        onControlBufferLow: (cb) => c.onControlBufferLow?.(cb) ?? (() => {}),
        hasControlBufferMonitor: () => (okMon ? (c.hasControlBufferMonitor?.() ?? true) : false),
      },
    });
    this.unsub = o.transport.onControl((from, msg) => this.onControl(from, msg));
  }

  getResyncGen = (): number => this.resyncGen;
  getCompletedResyncCount = (): number => this.completedResyncCount;
  hasActiveTransfers = (): boolean => this.xfer.hasActiveTransfers();
  private aid = (): number | null => this.o.getAttemptId?.() ?? this.o.getView()?.attemptId ?? null;
  private live = (aid: number): boolean =>
    !this.disposed && this.aid() === aid && this.o.getView()?.state === 'playing';
  private mkWait(cb: () => void): FrontierWaitHandle {
    if (this.o.startWait) return this.o.startWait(cb, 10_000);
    const sig = AbortSignal.timeout(10_000);
    sig.addEventListener('abort', cb, { once: true });
    const done = (): void => sig.removeEventListener('abort', cb);
    return { cancel: done, done };
  }
  private updatePump(): void {
    const active = !this.disposed && Boolean(this.host || this.guest || this.xfer.hasActiveTransfers());
    if (active && !this.pump) this.pump = setInterval(() => this.xfer.tick(Date.now()), 25);
    if (!active && this.pump) void [clearInterval(this.pump), (this.pump = null)];
  }
  private emitPhase(next: ResyncPhase): void {
    if (this.phase === next) return;
    this.phase = next;
    this.o.onResyncPhaseChange?.(next);
  }
  private setPaused(paused: boolean): void {
    this.o.onPauseStateChange?.(paused);
    if (paused) this.o.core.pause();
    else this.o.core.resume();
  }
  private txResume(aid: number, resyncId: string, targetFrame: number, ok: boolean, gen?: number): void {
    const b = { type: 'resync-resume' as const, attemptId: aid, resyncId, targetFrame, ok };
    this.o.transport.sendControl(gen === undefined ? b : { ...b, resyncGen: gen });
  }
  private finish(ok: boolean, frame: number, reason?: string): void {
    if (ok) {
      this.completedResyncCount += 1;
      this.o.onResyncCompleted?.(frame, this.resyncGen);
    }
    this.setPaused(false);
    this.emitPhase(
      ok ? 'resumed' : reason === 'attempt changed' || reason === 'host disconnected' ? null : 'unresolved',
    );
    this.o.onStatus?.(ok ? `Resynced at frame ${frame}.` : `Resync cancelled (${reason}); resuming match.`);
  }

  syncRoomView(view: RoomView): void {
    if (this.disposed) return;
    if (this.lastAttempt !== view.attemptId || view.state !== 'playing') {
      if (this.lastAttempt !== view.attemptId) {
        [this.lastAttempt, this.resyncGen, this.lastDesyncFrame, this.completedResyncCount] = [
          view.attemptId,
          0,
          null,
          0,
        ];
      }
      if (this.preparing) {
        this.prepSeq += 1;
        this.preparing = false;
        this.unpause();
      }
      this.endSession('host', 'attempt changed');
      this.endSession('guest', 'attempt changed');
      this.emitPhase(null);
    }
    this.xfer.syncRoomView(view);
    if (this.guest) {
      const hs = view.seats.find((x) => x.slot === this.guest?.hostSlot);
      const ok = Boolean(hs && (this.guest.readySent ? view.state === 'playing' && seatUnsealed(hs) : seatReady(hs)));
      if (!ok || view.matchHostSlot !== this.guest.hostSlot) this.endSession('guest', 'host disconnected');
    }
    const pend = this.host?.pending;
    if (!pend) return this.updatePump();
    for (const s of pend) {
      if (!inAttempt(view, s) || !view.seats.some((x) => x.slot === s && seatUnsealed(x))) {
        pend.delete(s);
        if (this.host) this.xfer.confirmDelivery(`${this.host.resyncId}-s${s}`);
      }
    }
    this.updatePump();
    if (pend.size === 0 && this.host) this.commitHost(this.host);
  }

  requestManualResync(): Promise<boolean> {
    return this.o.getResyncMode() === 'off' ? Promise.resolve(false) : this.beginHost(this.lastDesyncFrame ?? -1);
  }
  pushHostSnapshot(frame: number, snapshotBytes: Uint8Array): Promise<boolean> {
    if (!Number.isInteger(frame) || frame < 0 || snapshotBytes.byteLength === 0) return Promise.resolve(false);
    return this.beginHost(frame, 'manual', { frame, bytes: snapshotBytes });
  }
  onDesyncNotice(n: DesyncNotice): boolean {
    if (!this.disposed && n.attemptId === this.aid()) this.lastDesyncFrame = n.frame;
    return false;
  }

  private async beginHost(
    hint: number,
    reason: 'manual' | 'auto' = 'manual',
    provided?: { readonly frame: number; readonly bytes: Uint8Array },
  ): Promise<boolean> {
    if (this.disposed || this.preparing || this.committing || this.host || this.guest) return false;
    const [view, slot, aid] = [this.o.getView(), this.o.getLocalSlot(), this.aid()];
    if (!view || view.state !== 'playing' || slot === null || !inAttempt(view, slot) || !aid || aid <= 0) return false;
    if (!this.o.mutantSkipHostAuthCheck && slot !== view.matchHostSlot) return false;
    if (hasPeerReconnecting(view, slot)) {
      this.o.onStatus?.('Cannot resync while a player is reconnecting.');
      return false;
    }
    const initTargets = readyTargets(view, slot);
    this.lastDesyncFrame = null;
    const [resyncId, pf] = [`resync-${aid}-${(this.seq += 1)}`, Number.isInteger(hint) && hint >= 0 ? hint : 0];
    const prepId = (this.prepSeq += 1);
    const live = (): boolean => this.prepSeq === prepId && this.live(aid);
    try {
      this.preparing = true;
      this.setPaused(true);
      this.emitPhase('recovering');
      this.o.onStatus?.('Pausing match to resync…');
      const p = { type: 'resync-pause' as const, attemptId: aid, resyncId, hostSlot: slot, targetFrame: pf, reason };
      if (!this.o.mutantSkipResyncPause) this.o.transport.sendControl(p);
      let exp = provided ?? (await this.o.core.exportResyncSnapshot(hint));
      if (!provided && !exp && hint >= 0 && live()) exp = await this.o.core.exportResyncSnapshot(-1);
      const sha256 = exp && live() ? await computeSha256Hex(exp.bytes) : null;
      if (!live()) return this.prepSeq === prepId ? this.unpause() : false;
      const [cur, frame] = [this.o.getView(), exp?.frame ?? Math.max(0, hint)];
      const targets = readyTargets(cur, slot);
      if (!exp || !sha256 || hasPeerReconnecting(cur, slot)) {
        if (initTargets.length > 0 || targets.length > 0) this.txResume(aid, resyncId, frame, false);
        this.finish(false, frame, hasPeerReconnecting(cur, slot) ? 'peer reconnecting' : 'export failed');
        return false;
      }
      if (targets.length === 0) return await this.commit(aid, frame, exp.bytes, resyncId);
      const wait = this.mkWait(() => this.host?.resyncId === resyncId && this.endSession('host', 'timed out'));
      this.host = {
        attemptId: aid,
        resyncId,
        targetFrame: frame,
        pending: new Set(targets),
        targets,
        sent: new Set(),
        wait,
        payload: exp.bytes,
      };
      this.updatePump();
      const hdr = { type: 'resync-offer' as const, attemptId: aid, resyncId, hostSlot: slot, targetFrame: frame };
      const [payload, meta] = [exp.bytes, { totalBytes: exp.bytes.byteLength, sha256 }];
      for (const peer of targets) {
        const transferId = `${resyncId}-s${peer}`;
        this.o.transport.sendControl({ ...hdr, ...meta, targetSlot: peer, transferId }, peer);
        void this.xfer.startSend({ transferId, recipientSlot: peer, payload, payloadSha256: sha256, attemptId: aid });
      }
      return true;
    } catch (err) {
      if (!live()) return this.prepSeq === prepId ? this.unpause() : false;
      if (initTargets.length > 0) this.txResume(aid, resyncId, pf, false);
      this.finish(false, pf, err instanceof Error ? err.message : 'resync error');
      return false;
    } finally {
      if (this.prepSeq === prepId) this.preparing = false;
    }
  }

  private unpause(): false {
    if (!this.disposed) {
      this.o.onPauseStateChange?.(false);
      this.emitPhase(null);
    }
    return false;
  }

  private commitHost(hs: Session): void {
    for (const s of hs.targets ?? []) this.xfer.confirmDelivery(`${hs.resyncId}-s${s}`);
    void [(this.host = null), hs.wait.done(), this.updatePump()];
    if (hs.payload) void this.commit(hs.attemptId, hs.targetFrame, hs.payload, hs.resyncId);
  }

  private failClosed(msg: string): false {
    this.emitPhase('unresolved');
    this.o.onStatus?.(msg);
    this.o.onCommitTimeout?.();
    return false;
  }

  private async commit(aid: number, frame: number, payload: Uint8Array, rid?: string, gen?: number): Promise<boolean> {
    if (this.committing || !this.live(aid)) return false;
    this.committing = true;
    let w: FrontierWaitHandle | undefined;
    try {
      const deadline = new Promise<boolean>((r) => (w = this.mkWait(() => r(false))));
      const ok = await Promise.race([this.o.core.installResyncSnapshot(frame, payload).catch(() => false), deadline]);
      if (!this.live(aid)) return this.unpause();
      if (ok) this.resyncGen = gen ?? (this.resyncGen + 1) & 3;
      if (rid === undefined && !ok) return this.failClosed('Snapshot install failed during resync.');
      if (rid !== undefined) this.txResume(aid, rid, frame, ok, ok ? this.resyncGen : undefined);
      this.finish(ok, frame, ok ? undefined : 'snapshot install failed');
      return ok;
    } finally {
      w?.done();
      this.committing = false;
    }
  }

  private endSession(role: 'host' | 'guest', reason: string, rFrame?: number): void {
    const s = role === 'host' ? this.host : this.guest;
    if (!s) return;
    if (role === 'host') this.host = null;
    else this.guest = null;
    s.wait.cancel();
    if (role === 'host') this.xfer.cancelAllSends('error');
    else if (s.transferId) this.xfer.cancelReceive(s.transferId, 'error');
    this.updatePump();
    if (role === 'host') this.txResume(s.attemptId, s.resyncId, s.targetFrame, false);
    this.finish(false, rFrame ?? s.targetFrame, reason);
  }

  private onControl(from: number, msg: ControlMessage): void {
    const [aid, view] = [this.aid(), this.o.getView()];
    if (this.disposed || aid === null || !view || ('attemptId' in msg && msg.attemptId !== aid)) return;
    if (msg.type === 'manual-resync-request') {
      const s = view.seats.find((x) => x.slot === from);
      if (this.o.getResyncMode() !== 'off' && from === msg.requesterSlot && inAttempt(view, from) && s && seatReady(s))
        void this.beginHost(this.lastDesyncFrame ?? -1);
      return;
    }
    if (msg.type === 'resync-ready') {
      const hs = this.host;
      if (!hs?.pending || msg.resyncId !== hs.resyncId || msg.slot !== from || !hs.pending.has(from)) return;
      if (msg.ok && !hs.sent?.has(from)) return;
      hs.pending.delete(from);
      this.xfer.confirmDelivery(`${hs.resyncId}-s${from}`);
      this.updatePump();
      if (!msg.ok) this.endSession('host', 'peer rejected snapshot');
      else if (hs.pending.size === 0) this.commitHost(hs);
      return;
    }
    if (!this.o.mutantSkipHostAuthCheck && from !== view.matchHostSlot) return;
    if (msg.type === 'resync-pause' || msg.type === 'resync-offer') {
      const slot = this.o.getLocalSlot();
      const badHost = !this.o.mutantSkipHostAuthCheck && msg.hostSlot !== view.matchHostSlot;
      if (badHost || slot === null || !inAttempt(view, slot)) return;
      if (msg.type === 'resync-offer' && msg.targetSlot !== slot) return;
      if (this.committing || (msg.type === 'resync-offer' && this.guest?.transferId === msg.transferId)) return;
      const prev = this.guest;
      this.guest = null;
      if (prev) void [prev.wait.cancel(), prev.transferId && this.xfer.cancelReceive(prev.transferId, 'error')];
      this.setPaused(true);
      this.emitPhase('recovering');
      const { attemptId, resyncId, targetFrame } = msg;
      const tid = msg.type === 'resync-offer' ? msg.transferId : '';
      const wait = this.mkWait(() => this.endSession('guest', 'timed out'));
      this.guest = { attemptId, resyncId, hostSlot: from, targetFrame, transferId: tid, wait };
      if (msg.type === 'resync-offer') {
        const { totalBytes, sha256: expectedSha256 } = msg;
        this.xfer.expectReceive({ transferId: tid, senderSlot: from, totalBytes, expectedSha256, attemptId: aid });
        this.updatePump();
      }
    } else if (msg.type === 'resync-resume' && this.guest?.resyncId === msg.resyncId) {
      const gs = this.guest;
      if (msg.ok === false || !gs.payload)
        return this.endSession('guest', msg.ok === false ? 'host aborted' : 'missing snapshot', msg.targetFrame);
      this.guest = null;
      gs.wait.done();
      this.updatePump();
      void this.commit(gs.attemptId, msg.targetFrame, gs.payload, undefined, msg.resyncGen);
    }
  }

  private onTransfer(ev: TransferEvent): void {
    if (this.disposed) return;
    const hs = this.host;
    if (hs && ev.transferId.startsWith(`${hs.resyncId}-s`)) {
      if (ev.type === 'sent') hs.sent?.add(ev.recipientSlot);
      this.updatePump();
      return;
    }
    const [gs, slot] = [this.guest, this.o.getLocalSlot()];
    if (!gs || ev.transferId !== gs.transferId) return;
    const ack = (ok: boolean): void => {
      const m = { type: 'resync-ready' as const, attemptId: gs.attemptId, resyncId: gs.resyncId, slot: slot ?? 0, ok };
      if (slot !== null && gs.hostSlot !== undefined) this.o.transport.sendControl(m, gs.hostSlot);
    };
    if (ev.type === 'received' && ev.fromSlot === gs.hostSlot) {
      [gs.payload, gs.readySent] = [ev.payload, true];
      gs.wait.cancel();
      gs.wait = this.mkWait(() => {
        if (this.disposed || this.guest !== gs) return;
        this.guest = null;
        this.updatePump();
        this.failClosed('Resync confirmation timed out — please retry or leave attempt.');
      });
      this.updatePump();
      ack(true);
    } else if (ev.type === 'hash-mismatch' || (ev.type === 'cancelled' && ev.role === 'receiver')) {
      ack(false);
      this.endSession('guest', 'transfer failed');
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.emitPhase(null);
    this.disposed = true;
    if (this.host || this.guest || this.preparing || this.committing) this.o.onPauseStateChange?.(false);
    for (const s of [this.host, this.guest]) s?.wait.cancel();
    void [(this.host = this.guest = null), this.updatePump(), this.unsub(), this.xfer.dispose()];
  }
}

export function mountResyncCoordinator(
  opts: Omit<ResyncCoordinatorOptions, 'getResyncMode'> & { readonly doc: Document },
): ResyncCoordinator {
  const sel = opts.doc.getElementById(PLAY_IDS.optResync);
  return new ResyncCoordinator({
    ...opts,
    getResyncMode: () =>
      typeof HTMLSelectElement !== 'undefined' && sel instanceof HTMLSelectElement && isHostResyncMode(sel.value)
        ? sel.value
        : 'manual',
    onResyncCompleted: (f, gen) => opts.onResyncCompleted?.(f, gen),
  });
}
