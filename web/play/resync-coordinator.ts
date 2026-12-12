import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { DesyncNotice } from '../netcode/rollback-types.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import { ControlTransferManager } from '../transport/control-transfer-manager.ts';
import type { ControlBufferPort, TransferEvent } from '../transport/control-transfer-policy.ts';
import { computeSha256Hex } from '../transport/resumable-transfer.ts';
import type { FrontierWaitHandle } from './core-host.ts';
import { isHostResyncMode, type HostResyncMode } from './host-settings.ts';
import { PLAY_IDS } from './play-ids.ts';
import { setShown } from './shell-binder.ts';

type Snap = { readonly frame: number; readonly bytes: Uint8Array } | null;
export interface ResyncCoordinatorOptions {
  readonly transport: TransportAdapter;
  readonly core: {
    pause(): void;
    resume(): void;
    exportResyncSnapshot(f: number): Promise<Snap>;
    installResyncSnapshot(f: number, b: Uint8Array): Promise<boolean>;
  };
  readonly getView: () => RoomView | null;
  readonly getLocalSlot: () => number | null;
  readonly getResyncMode: () => HostResyncMode;
  readonly getAttemptId?: () => number | null;
  readonly nowMs?: () => number;
  readonly startWait?: (cb: () => void, ms: number) => FrontierWaitHandle;
  readonly readyTimeoutMs?: number;
  readonly onStatus?: (msg: string) => void;
  readonly onPauseStateChange?: (paused: boolean) => void;
  readonly onResyncCompleted?: (frame: number, resyncGen: number) => void;
  readonly mutantSkipResyncPause?: boolean;
  readonly mutantSkipHostAuthCheck?: boolean;
}
type Session = {
  readonly attemptId: number;
  readonly resyncId: string;
  readonly targetFrame: number;
  readonly wait: FrontierWaitHandle;
  readonly pending?: Set<number>;
  readonly hostSlot?: number;
  readonly transferId?: string;
};

const seatReady = (s: RoomView['seats'][number]): boolean => Boolean(s.pid && s.connected && s.sealedAtFrame === null);
const readyTargets = (v: RoomView | null, host: number): number[] =>
  v ? v.seats.flatMap((s) => (s.slot !== host && seatReady(s) ? [s.slot] : [])) : [];

export class ResyncCoordinator {
  private readonly o: ResyncCoordinatorOptions;
  private readonly xfer: ControlTransferManager;
  private readonly unsub: () => void;
  private pump: ReturnType<typeof setInterval> | null = null;
  private host: Session | null = null;
  private guest: Session | null = null;
  private preparing = false;
  private seq = 0;
  private resyncGen = 0;
  private disposed = false;
  private lastDesyncFrame: number | null = null;
  private lastAttempt: number | null = null;

  constructor(opts: ResyncCoordinatorOptions) {
    this.o = opts;
    // SAFETY: Optional runtime check for SFU transports exposing WebRTC DataChannel backpressure telemetry.
    const c = opts.transport as TransportAdapter & Partial<ControlBufferPort>;
    const okMon = typeof c.getControlBufferedAmount === 'function' && typeof c.onControlBufferLow === 'function';
    this.xfer = new ControlTransferManager({
      transport: opts.transport,
      nowMs: () => this.o.nowMs?.() ?? Date.now(),
      stallDeadlineMs: opts.readyTimeoutMs ?? 10_000,
      onEvent: (ev: TransferEvent) => this.onTransfer(ev),
      buffer: {
        getControlBufferedAmount: () => c.getControlBufferedAmount?.() ?? 0,
        onControlBufferLow: (cb) => c.onControlBufferLow?.(cb) ?? (() => {}),
        hasControlBufferMonitor: () => (okMon ? (c.hasControlBufferMonitor?.() ?? true) : false),
      },
    });
    this.unsub = opts.transport.onControl((from, msg) => this.onControl(from, msg));
  }

  getResyncGen = (): number => this.resyncGen;
  private aid = (): number | null => this.o.getAttemptId?.() ?? this.o.getView()?.attemptId ?? null;
  private mkWait(cb: () => void): FrontierWaitHandle {
    const ms = this.o.readyTimeoutMs ?? 10_000;
    if (this.o.startWait) return this.o.startWait(cb, ms);
    const sig = AbortSignal.timeout(ms);
    sig.addEventListener('abort', cb, { once: true });
    const done = (): void => sig.removeEventListener('abort', cb);
    return { cancel: done, done };
  }
  private updatePump(): void {
    const active = !this.disposed && Boolean(this.host || this.guest);
    if (active && !this.pump) this.pump = setInterval(() => this.xfer.tick(this.o.nowMs?.() ?? Date.now()), 25);
    else if (!active && this.pump) {
      clearInterval(this.pump);
      this.pump = null;
    }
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
    if (ok) this.o.onResyncCompleted?.(frame, this.resyncGen);
    this.setPaused(false);
    this.o.onStatus?.(ok ? `Resynced at frame ${frame}.` : `Resync cancelled (${reason}); resuming match.`);
  }

  syncRoomView(view: RoomView): void {
    if (this.disposed) return;
    if (this.lastAttempt !== view.attemptId) {
      [this.lastAttempt, this.resyncGen, this.lastDesyncFrame] = [view.attemptId, 0, null];
      this.endSession('host', 'attempt changed');
      this.endSession('guest', 'attempt changed');
    }
    this.xfer.syncRoomView(view);
    if (this.guest) {
      const hs = view.seats.find((x) => x.slot === this.guest?.hostSlot);
      if (!hs || !seatReady(hs) || view.matchHostSlot !== this.guest.hostSlot)
        this.endSession('guest', 'host disconnected');
    }
    const pend = this.host?.pending;
    if (!pend) return;
    for (const slot of pend) {
      const s = view.seats.find((x) => x.slot === slot);
      if (!s || !seatReady(s)) pend.delete(slot);
    }
    if (pend.size === 0) this.endSession('host', null);
  }

  requestManualResync(): Promise<boolean> {
    return this.o.getResyncMode() === 'off'
      ? Promise.resolve(false)
      : this.beginHost('manual', this.lastDesyncFrame ?? -1);
  }
  onDesyncNotice(n: DesyncNotice): boolean {
    if (!this.disposed && n.attemptId === this.aid()) this.lastDesyncFrame = n.frame;
    return false;
  }

  private async beginHost(reason: 'manual' | 'auto', hint: number): Promise<boolean> {
    if (this.disposed || this.preparing || this.host || this.guest) return false;
    const [view, slot, aid] = [this.o.getView(), this.o.getLocalSlot(), this.aid()];
    if (!view || view.state !== 'playing' || slot === null || !aid || aid <= 0) return false;
    if (this.o.mutantSkipHostAuthCheck !== true && slot !== view.matchHostSlot) return false;
    const initTargets = readyTargets(view, slot);
    this.lastDesyncFrame = null;
    const [resyncId, pf] = [`resync-${aid}-${(this.seq += 1)}`, Number.isInteger(hint) && hint >= 0 ? hint : 0];
    const live = (): boolean => !this.disposed && this.aid() === aid;
    try {
      this.preparing = true;
      this.setPaused(true);
      this.o.onStatus?.('Pausing match to resync…');
      const p = { type: 'resync-pause' as const, attemptId: aid, resyncId, hostSlot: slot, targetFrame: pf, reason };
      if (!this.o.mutantSkipResyncPause) this.o.transport.sendControl(p);
      let exp = await this.o.core.exportResyncSnapshot(hint);
      if (!exp && hint >= 0 && live()) exp = await this.o.core.exportResyncSnapshot(-1);
      const sha256 = exp && live() ? await computeSha256Hex(exp.bytes) : null;
      const installed = exp && sha256 && live() ? await this.o.core.installResyncSnapshot(exp.frame, exp.bytes) : false;
      if (!live()) {
        this.o.onPauseStateChange?.(false);
        return false;
      }
      const [ok, targets, frame] = [
        Boolean(exp && sha256 && installed),
        readyTargets(this.o.getView(), slot),
        exp?.frame ?? Math.max(0, hint),
      ];
      if (!ok || !exp || !sha256 || targets.length === 0) {
        if (ok) this.resyncGen = (this.resyncGen + 1) & 3;
        if (initTargets.length > 0 || targets.length > 0)
          this.txResume(aid, resyncId, frame, ok, ok ? this.resyncGen : undefined);
        this.finish(ok, frame, ok ? undefined : 'export/install failed');
        return ok;
      }
      const wait = this.mkWait(() => this.host?.resyncId === resyncId && this.endSession('host', 'timed out'));
      this.host = { attemptId: aid, resyncId, targetFrame: frame, pending: new Set(targets), wait };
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
      if (live() && initTargets.length > 0) this.txResume(aid, resyncId, pf, false);
      if (live()) this.finish(false, pf, err instanceof Error ? err.message : 'resync error');
      else if (!this.disposed) this.o.onPauseStateChange?.(false);
      return false;
    } finally {
      this.preparing = false;
    }
  }

  private endSession(role: 'host' | 'guest', reason: string | null, rFrame?: number, nextGen?: number): void {
    const s = role === 'host' ? this.host : this.guest;
    if (!s) return;
    if (role === 'host') this.host = null;
    else this.guest = null;
    const ok = reason === null;
    if (ok) {
      s.wait.done();
      this.resyncGen = nextGen ?? (this.resyncGen + 1) & 3;
    } else {
      s.wait.cancel();
      if (role === 'host') this.xfer.cancelAllSends('error');
      else if (s.transferId) this.xfer.cancelReceive(s.transferId, 'error');
    }
    this.updatePump();
    if (role === 'host') this.txResume(s.attemptId, s.resyncId, s.targetFrame, ok, ok ? this.resyncGen : undefined);
    this.finish(ok, rFrame ?? s.targetFrame, reason ?? undefined);
  }

  private onControl(from: number, msg: ControlMessage): void {
    const [aid, view] = [this.aid(), this.o.getView()];
    if (this.disposed || aid === null || !view || ('attemptId' in msg && msg.attemptId !== aid)) return;
    if (msg.type === 'manual-resync-request') {
      const s = view.seats.find((x) => x.slot === from);
      if (this.o.getResyncMode() !== 'off' && from === msg.requesterSlot && s && seatReady(s))
        void this.beginHost('manual', this.lastDesyncFrame ?? -1);
      return;
    }
    if (msg.type === 'resync-ready') {
      const hs = this.host;
      if (!hs?.pending || msg.resyncId !== hs.resyncId || msg.slot !== from || !hs.pending.delete(from)) return;
      if (!msg.ok || hs.pending.size === 0) this.endSession('host', msg.ok ? null : 'peer rejected snapshot');
      return;
    }
    const skipAuth = this.o.mutantSkipHostAuthCheck === true;
    if (!skipAuth && from !== view.matchHostSlot) return;
    if (msg.type === 'resync-pause' || msg.type === 'resync-offer') {
      const badHost = !skipAuth && msg.hostSlot !== view.matchHostSlot;
      if (badHost || (msg.type === 'resync-offer' && msg.targetSlot !== this.o.getLocalSlot())) return;
      this.setPaused(true);
      this.guest?.wait.cancel();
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
      this.endSession('guest', msg.ok === false ? 'host aborted' : null, msg.targetFrame, msg.resyncGen);
    }
  }

  private onTransfer(ev: TransferEvent): void {
    const [gs, slot] = [this.guest, this.o.getLocalSlot()];
    if (!gs || this.disposed || ev.transferId !== gs.transferId) return;
    const ack = (ok: boolean): void => {
      const m = { type: 'resync-ready' as const, attemptId: gs.attemptId, resyncId: gs.resyncId, slot: slot ?? 0, ok };
      if (slot !== null && gs.hostSlot !== undefined) this.o.transport.sendControl(m, gs.hostSlot);
    };
    if (ev.type === 'received' && ev.fromSlot === gs.hostSlot) {
      void this.o.core.installResyncSnapshot(gs.targetFrame, ev.payload).then((ok) => {
        if (this.disposed || this.guest !== gs) return;
        ack(ok);
        if (!ok) this.endSession('guest', 'snapshot install failed');
      });
    } else if (ev.type === 'hash-mismatch' || (ev.type === 'cancelled' && ev.role === 'receiver')) {
      ack(false);
      this.endSession('guest', 'transfer failed');
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.host || this.guest || this.preparing) this.o.onPauseStateChange?.(false);
    for (const s of [this.host, this.guest]) s?.wait.cancel();
    this.host = this.guest = null;
    this.updatePump();
    this.unsub();
    this.xfer.dispose();
  }
}

export function mountResyncCoordinator(
  opts: Omit<ResyncCoordinatorOptions, 'getResyncMode' | 'nowMs' | 'readyTimeoutMs'> & { readonly doc: Document },
): ResyncCoordinator {
  const g = (id: string) => opts.doc.getElementById(id);
  const [sel, banner, raw] = [g(PLAY_IDS.optResync), g(PLAY_IDS.desyncBanner), g(PLAY_IDS.manualResyncBtn)];
  const ac = new AbortController();
  const coord = new ResyncCoordinator({
    ...opts,
    getResyncMode: () => (sel instanceof HTMLSelectElement && isHostResyncMode(sel.value) ? sel.value : 'manual'),
    onResyncCompleted: (f, gen) => [setShown(banner, false), opts.onResyncCompleted?.(f, gen)],
  });
  if (raw instanceof HTMLButtonElement)
    raw.addEventListener('click', () => void coord.requestManualResync(), { signal: ac.signal });
  const orig = coord.dispose.bind(coord);
  coord.dispose = () => [ac.abort(), orig()];
  return coord;
}
