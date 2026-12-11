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

export interface ResyncCoordinatorOptions {
  readonly transport: TransportAdapter;
  readonly core: {
    pause(): void;
    resume(): void;
    exportResyncSnapshot(targetFrame: number): Promise<{ readonly frame: number; readonly bytes: Uint8Array } | null>;
    installResyncSnapshot(targetFrame: number, bytes: Uint8Array): Promise<boolean>;
  };
  readonly getView: () => RoomView | null;
  readonly getLocalSlot: () => number | null;
  readonly getResyncMode: () => HostResyncMode;
  readonly getAttemptId?: (() => number | null) | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly startWait?: ((onDeadline: () => void, timeoutMs: number) => FrontierWaitHandle) | undefined;
  readonly readyTimeoutMs?: number | undefined;
  readonly onStatus?: ((message: string) => void) | undefined;
  readonly onResyncCompleted?: ((frame: number) => void) | undefined;
  readonly mutantSkipResyncPause?: boolean | undefined;
  readonly mutantSkipHostAuthCheck?: boolean | undefined;
}
interface Session {
  readonly attemptId: number;
  readonly resyncId: string;
  readonly targetFrame: number;
  readonly wait: FrontierWaitHandle;
  readonly pending?: Set<number>;
  readonly hostSlot?: number;
  readonly transferId?: string;
}

const seatReady = (s: RoomView['seats'][number]): boolean => Boolean(s.pid && s.connected && s.sealedAtFrame === null);
const readyTargets = (view: RoomView | null, host: number): number[] => {
  const out: number[] = [];
  if (view) for (const s of view.seats) if (s.slot !== host && seatReady(s)) out.push(s.slot);
  return out;
};

export class ResyncCoordinator {
  private readonly o: ResyncCoordinatorOptions;
  private readonly xfer: ControlTransferManager;
  private readonly unsub: () => void;
  private pump: ReturnType<typeof setInterval> | null = null;
  private host: Session | null = null;
  private guest: Session | null = null;
  private preparing = false;
  private seq = 0;
  private lastAttempt: number | null = null;
  private lastAutoMs = Number.NEGATIVE_INFINITY;
  private autoCount = 0;
  private disposed = false;

  constructor(opts: ResyncCoordinatorOptions) {
    this.o = opts;
    // SAFETY: Optional runtime check for SFU transports exposing WebRTC DataChannel backpressure telemetry.
    const c = opts.transport as TransportAdapter & Partial<ControlBufferPort>;
    const getAmt = typeof c.getControlBufferedAmount === 'function' ? c.getControlBufferedAmount.bind(c) : null;
    const onLow = typeof c.onControlBufferLow === 'function' ? c.onControlBufferLow.bind(c) : null;
    const buffer: ControlBufferPort = {
      getControlBufferedAmount: getAmt ?? (() => 0),
      onControlBufferLow: onLow ?? (() => () => {}),
      hasControlBufferMonitor: getAmt && onLow ? (c.hasControlBufferMonitor?.bind(c) ?? (() => true)) : () => false,
    };
    this.xfer = new ControlTransferManager({
      transport: opts.transport,
      buffer,
      nowMs: () => this.o.nowMs?.() ?? Date.now(),
      stallDeadlineMs: opts.readyTimeoutMs ?? 10_000,
      onEvent: (ev) => this.onTransfer(ev),
    });
    this.unsub = opts.transport.onControl((from, msg) => this.onControl(from, msg));
  }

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
    const active = !this.disposed && (this.host !== null || this.guest !== null);
    if (active && !this.pump) this.pump = setInterval(() => this.xfer.tick(this.o.nowMs?.() ?? Date.now()), 25);
    else if (!active && this.pump) {
      clearInterval(this.pump);
      this.pump = null;
    }
  }
  private sendResume(attemptId: number, resyncId: string, targetFrame: number, ok: boolean): void {
    this.o.transport.sendControl({ type: 'resync-resume', attemptId, resyncId, targetFrame, ok });
  }
  private finish(ok: boolean, frame: number, reason?: string): void {
    this.o.core.resume();
    if (ok) this.o.onResyncCompleted?.(frame);
    this.o.onStatus?.(ok ? `Resynced at frame ${frame}.` : `Resync cancelled (${reason}); resuming match.`);
  }

  syncRoomView(view: RoomView): void {
    if (this.disposed) return;
    if (this.lastAttempt !== view.attemptId) {
      [this.lastAttempt, this.autoCount, this.lastAutoMs] = [view.attemptId, 0, Number.NEGATIVE_INFINITY];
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

  async requestManualResync(): Promise<boolean> {
    return this.o.getResyncMode() === 'off' ? false : this.beginHost('manual', -1);
  }
  async onDesyncNotice(n: DesyncNotice): Promise<boolean> {
    if (this.disposed || this.o.getResyncMode() !== 'auto') return false;
    const now = this.o.nowMs?.() ?? Date.now();
    return now - this.lastAutoMs >= 5000 && this.autoCount < 3 && n.attemptId === this.aid()
      ? this.beginHost('auto', n.frame)
      : false;
  }

  private async beginHost(reason: 'manual' | 'auto', hint: number): Promise<boolean> {
    if (this.disposed || this.preparing || this.host || this.guest) return false;
    const [view, slot, aid] = [this.o.getView(), this.o.getLocalSlot(), this.aid()];
    if (!view || view.state !== 'playing' || slot === null || aid === null || aid <= 0) return false;
    if (this.o.mutantSkipHostAuthCheck !== true && slot !== view.matchHostSlot) return false;
    const initTargets = readyTargets(view, slot);
    if (reason === 'auto') [this.lastAutoMs, this.autoCount] = [this.o.nowMs?.() ?? Date.now(), this.autoCount + 1];
    const resyncId = `resync-${aid}-${(this.seq += 1)}`;
    const tp = this.o.transport;
    const live = (): boolean => !this.disposed && this.aid() === aid;
    this.preparing = true;
    this.o.core.pause();
    this.o.onStatus?.(reason === 'auto' ? 'Desync detected — pausing match to resync…' : 'Pausing match to resync…');
    if (this.o.mutantSkipResyncPause !== true)
      tp.sendControl({ type: 'resync-pause', attemptId: aid, resyncId, hostSlot: slot, targetFrame: hint, reason });
    try {
      let exp = await this.o.core.exportResyncSnapshot(hint);
      if (!exp && hint >= 0 && live()) exp = await this.o.core.exportResyncSnapshot(-1);
      const sha256 = exp && live() ? await computeSha256Hex(exp.bytes) : null;
      const installed = exp && sha256 && live() ? await this.o.core.installResyncSnapshot(exp.frame, exp.bytes) : false;
      if (!live()) return false;
      const targets = readyTargets(this.o.getView(), slot);
      const ok = Boolean(exp && sha256 && installed);
      const frame = exp?.frame ?? Math.max(0, hint);
      if (!ok || !exp || !sha256 || targets.length === 0) {
        if (initTargets.length > 0 || targets.length > 0) this.sendResume(aid, resyncId, frame, ok);
        this.finish(ok, frame, ok ? undefined : 'export/install failed');
        return ok;
      }
      const [totalBytes, payload] = [exp.bytes.byteLength, exp.bytes];
      const wait = this.mkWait(() => this.host?.resyncId === resyncId && this.endSession('host', 'timed out'));
      this.host = { attemptId: aid, resyncId, targetFrame: frame, pending: new Set(targets), wait };
      this.updatePump();
      const base = {
        type: 'resync-offer' as const,
        attemptId: aid,
        resyncId,
        hostSlot: slot,
        targetFrame: frame,
        totalBytes,
        sha256,
      };
      for (const peer of targets) {
        const transferId = `${resyncId}-s${peer}`;
        tp.sendControl({ ...base, transferId }, peer);
        void this.xfer.startSend({ transferId, recipientSlot: peer, payload, payloadSha256: sha256, attemptId: aid });
      }
      return true;
    } finally {
      this.preparing = false;
    }
  }

  private endSession(role: 'host' | 'guest', cancelReason: string | null, resumeFrame?: number): void {
    const s = role === 'host' ? this.host : this.guest;
    if (!s) return;
    if (role === 'host') this.host = null;
    else this.guest = null;
    const ok = cancelReason === null;
    if (ok) s.wait.done();
    else {
      s.wait.cancel();
      if (role === 'host') this.xfer.cancelAllSends('error');
      else if (s.transferId) this.xfer.cancelReceive(s.transferId, 'error');
    }
    this.updatePump();
    if (role === 'host') this.sendResume(s.attemptId, s.resyncId, s.targetFrame, ok);
    this.finish(ok, resumeFrame ?? s.targetFrame, cancelReason ?? undefined);
  }

  private onControl(from: number, msg: ControlMessage): void {
    if (this.disposed) return;
    const [aid, view] = [this.aid(), this.o.getView()];
    if (aid === null || !view || ('attemptId' in msg && msg.attemptId !== aid)) return;
    if (msg.type === 'manual-resync-request') {
      const s = view.seats.find((x) => x.slot === from);
      if (this.o.getResyncMode() !== 'off' && from === msg.requesterSlot && s && seatReady(s))
        void this.beginHost('manual', -1);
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
      if (!skipAuth && msg.hostSlot !== view.matchHostSlot) return;
      this.o.core.pause();
      this.guest?.wait.cancel();
      const { attemptId, resyncId, targetFrame } = msg;
      const transferId = msg.type === 'resync-offer' ? msg.transferId : '';
      const wait = this.mkWait(() => this.endSession('guest', 'timed out'));
      this.guest = { attemptId, resyncId, hostSlot: from, targetFrame, transferId, wait };
      if (msg.type === 'resync-offer') {
        this.xfer.expectReceive({
          transferId,
          senderSlot: from,
          totalBytes: msg.totalBytes,
          expectedSha256: msg.sha256,
          attemptId: aid,
        });
        this.updatePump();
      }
    } else if (msg.type === 'resync-resume' && this.guest?.resyncId === msg.resyncId) {
      this.endSession('guest', msg.ok === false ? 'host aborted' : null, msg.targetFrame);
    }
  }

  private onTransfer(ev: TransferEvent): void {
    const [gs, slot, tp] = [this.guest, this.o.getLocalSlot(), this.o.transport];
    if (!gs || this.disposed || ev.transferId !== gs.transferId) return;
    const ack = (ok: boolean): void => {
      if (slot !== null && gs.hostSlot !== undefined) {
        tp.sendControl({ type: 'resync-ready', attemptId: gs.attemptId, resyncId: gs.resyncId, slot, ok }, gs.hostSlot);
      }
    };
    if (ev.type === 'received' && ev.fromSlot === gs.hostSlot) {
      void this.o.core.installResyncSnapshot(gs.targetFrame, ev.payload).then((ok) => {
        if (!this.disposed && this.guest === gs) {
          ack(ok);
          if (!ok) this.endSession('guest', 'snapshot install failed');
        }
      });
    } else if (ev.type === 'hash-mismatch' || (ev.type === 'cancelled' && ev.role === 'receiver')) {
      ack(false);
      this.endSession('guest', 'transfer failed');
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.host?.wait.cancel();
    this.guest?.wait.cancel();
    this.host = this.guest = null;
    this.updatePump();
    this.unsub();
    this.xfer.dispose();
  }
}

export function mountResyncCoordinator(
  opts: Omit<ResyncCoordinatorOptions, 'getResyncMode' | 'nowMs' | 'readyTimeoutMs'> & { readonly doc: Document },
): ResyncCoordinator {
  const [sel, banner, rawBtn] = [PLAY_IDS.optResync, PLAY_IDS.desyncBanner, PLAY_IDS.manualResyncBtn].map((id) =>
    opts.doc.getElementById(id),
  );
  const btn = rawBtn instanceof HTMLButtonElement ? rawBtn : null;
  const onResyncCompleted = (f: number): void => {
    setShown(banner, false);
    opts.onResyncCompleted?.(f);
  };
  const getResyncMode = (): HostResyncMode =>
    sel instanceof HTMLSelectElement && isHostResyncMode(sel.value) ? sel.value : 'manual';
  const coord = new ResyncCoordinator({ ...opts, getResyncMode, onResyncCompleted });
  const onClick = (): void => void coord.requestManualResync();
  btn?.addEventListener('click', onClick);
  const orig = coord.dispose.bind(coord);
  coord.dispose = (): void => {
    btn?.removeEventListener('click', onClick);
    orig();
  };
  return coord;
}
