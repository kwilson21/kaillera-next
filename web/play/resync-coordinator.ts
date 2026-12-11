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

const DEFAULT_READY_TIMEOUT_MS = 10_000;

export interface ResyncCorePort {
  pause(): void;
  resume(): void;
  exportResyncSnapshot(targetFrame: number): Promise<{ readonly frame: number; readonly bytes: Uint8Array } | null>;
  installResyncSnapshot(targetFrame: number, bytes: Uint8Array): Promise<boolean>;
}
export interface ResyncCoordinatorOptions {
  readonly transport: TransportAdapter;
  readonly core: ResyncCorePort;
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

function resolveBufferPort(t: TransportAdapter): ControlBufferPort {
  // SAFETY: Optional runtime check for SFU transports exposing WebRTC DataChannel backpressure telemetry.
  const c = t as TransportAdapter & Partial<ControlBufferPort>;
  if (typeof c.getControlBufferedAmount !== 'function' || typeof c.onControlBufferLow !== 'function') {
    return {
      getControlBufferedAmount: () => 0,
      onControlBufferLow: () => () => {},
      hasControlBufferMonitor: () => false,
    };
  }
  return {
    getControlBufferedAmount: c.getControlBufferedAmount.bind(c),
    onControlBufferLow: c.onControlBufferLow.bind(c),
    hasControlBufferMonitor: c.hasControlBufferMonitor ? c.hasControlBufferMonitor.bind(c) : () => true,
  };
}

const defaultWait = (cb: () => void, ms: number): FrontierWaitHandle => {
  const id = setTimeout(cb, ms);
  const done = (): void => clearTimeout(id);
  return { cancel: done, done };
};

const seatReady = (s: RoomView['seats'][number]): boolean => Boolean(s.pid && s.connected && s.sealedAtFrame === null);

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
    this.xfer = new ControlTransferManager({
      transport: opts.transport,
      buffer: resolveBufferPort(opts.transport),
      nowMs: () => this.o.nowMs?.() ?? Date.now(),
      stallDeadlineMs: opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
      onEvent: (ev) => this.onTransfer(ev),
    });
    this.unsub = opts.transport.onControl((from, msg) => this.onControl(from, msg));
  }

  private aid(): number | null {
    return this.o.getAttemptId?.() ?? this.o.getView()?.attemptId ?? null;
  }

  private updatePump(): void {
    const active = !this.disposed && (this.host !== null || this.guest !== null);
    if (active && !this.pump) this.pump = setInterval(() => this.xfer.tick(this.o.nowMs?.() ?? Date.now()), 25);
    else if (!active && this.pump) {
      clearInterval(this.pump);
      this.pump = null;
    }
  }
  private mkWait(cb: () => void): FrontierWaitHandle {
    return (this.o.startWait ?? defaultWait)(cb, this.o.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
  }

  syncRoomView(view: RoomView): void {
    if (this.disposed) return;
    if (this.lastAttempt !== view.attemptId) {
      [this.lastAttempt, this.autoCount, this.lastAutoMs] = [view.attemptId, 0, Number.NEGATIVE_INFINITY];
      this.endSession('host', 'attempt changed');
      this.endSession('guest', 'attempt changed');
    }
    this.xfer.syncRoomView(view);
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
    if (now - this.lastAutoMs < 5000 || this.autoCount >= 3) return false;
    return n.attemptId === this.aid() ? this.beginHost('auto', n.frame) : false;
  }

  private async beginHost(reason: 'manual' | 'auto', hint: number): Promise<boolean> {
    if (this.disposed || this.preparing || this.host || this.guest) return false;
    const [view, slot, aid] = [this.o.getView(), this.o.getLocalSlot(), this.aid()];
    if (!view || view.state !== 'playing' || slot === null || aid === null || aid <= 0) return false;
    if (this.o.mutantSkipHostAuthCheck !== true && slot !== view.matchHostSlot) return false;
    const targets: number[] = [];
    for (const s of view.seats) if (s.slot !== slot && seatReady(s)) targets.push(s.slot);
    if (reason === 'auto') [this.lastAutoMs, this.autoCount] = [this.o.nowMs?.() ?? Date.now(), this.autoCount + 1];
    const resyncId = `resync-${aid}-${(this.seq += 1)}`;
    const tp = this.o.transport;
    this.preparing = true;
    this.o.core.pause();
    this.o.onStatus?.(reason === 'auto' ? 'Desync detected — pausing match to resync…' : 'Pausing match to resync…');
    if (this.o.mutantSkipResyncPause !== true) {
      tp.sendControl({ type: 'resync-pause', attemptId: aid, resyncId, hostSlot: slot, targetFrame: hint, reason });
    }
    try {
      let exp = await this.o.core.exportResyncSnapshot(hint);
      if (!exp && hint >= 0) exp = await this.o.core.exportResyncSnapshot(-1);
      const sha256 = exp ? await computeSha256Hex(exp.bytes) : null;
      const live = (): boolean => !this.disposed && this.aid() === aid;
      if (!exp || !sha256 || !live() || !(await this.o.core.installResyncSnapshot(exp.frame, exp.bytes)) || !live()) {
        if (!this.disposed) {
          if (targets.length > 0)
            tp.sendControl({ type: 'resync-resume', attemptId: aid, resyncId, targetFrame: Math.max(0, hint) });
          this.o.core.resume();
        }
        return false;
      }
      const frame = exp.frame;
      if (targets.length === 0) {
        this.o.core.resume();
        this.o.onResyncCompleted?.(frame);
        return true;
      }
      const totalBytes = exp.bytes.byteLength;
      const payload = exp.bytes;
      this.host = {
        attemptId: aid,
        resyncId,
        targetFrame: frame,
        pending: new Set(targets),
        wait: this.mkWait(() => this.host?.resyncId === resyncId && this.endSession('host', 'timed out')),
      };
      this.updatePump();
      const offerBase = {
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
        tp.sendControl({ ...offerBase, transferId }, peer);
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
    if (cancelReason === null) s.wait.done();
    else {
      s.wait.cancel();
      if (role === 'host') this.xfer.cancelAllSends('error');
      else if (s.transferId) this.xfer.cancelReceive(s.transferId, 'error');
    }
    this.updatePump();
    if (role === 'host') {
      const { attemptId, resyncId, targetFrame } = s;
      this.o.transport.sendControl({ type: 'resync-resume', attemptId, resyncId, targetFrame });
    }
    this.o.core.resume();
    const f = resumeFrame ?? s.targetFrame;
    if (cancelReason === null) this.o.onResyncCompleted?.(f);
    this.o.onStatus?.(
      cancelReason === null ? `Resynced at frame ${f}.` : `Resync cancelled (${cancelReason}); resuming match.`,
    );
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
      if (
        hs?.pending &&
        msg.resyncId === hs.resyncId &&
        msg.slot === from &&
        hs.pending.delete(from) &&
        hs.pending.size === 0
      ) {
        this.endSession('host', null);
      }
      return;
    }
    const skipAuth = this.o.mutantSkipHostAuthCheck === true;
    if (!skipAuth && from !== view.matchHostSlot) return;
    if (msg.type === 'resync-pause' || msg.type === 'resync-offer') {
      if (!skipAuth && msg.hostSlot !== view.matchHostSlot) return;
      this.o.core.pause();
      this.guest?.wait.cancel();
      const transferId = msg.type === 'resync-offer' ? msg.transferId : '';
      this.guest = {
        attemptId: msg.attemptId,
        resyncId: msg.resyncId,
        hostSlot: from,
        targetFrame: msg.targetFrame,
        transferId,
        wait: this.mkWait(() => this.endSession('guest', 'timed out')),
      };
      if (msg.type === 'resync-offer') {
        const { totalBytes, sha256: expectedSha256 } = msg;
        this.xfer.expectReceive({ transferId, senderSlot: from, totalBytes, expectedSha256, attemptId: aid });
        this.updatePump();
      }
    } else if (msg.type === 'resync-resume' && this.guest?.resyncId === msg.resyncId) {
      this.endSession('guest', null, msg.targetFrame);
    }
  }

  private onTransfer(ev: TransferEvent): void {
    const gs = this.guest;
    if (!gs || this.disposed || ev.transferId !== gs.transferId) return;
    const sendAck = (ok: boolean): void => {
      const slot = this.o.getLocalSlot();
      const { attemptId, resyncId, hostSlot } = gs;
      if (slot !== null && hostSlot !== undefined) {
        this.o.transport.sendControl({ type: 'resync-ready', attemptId, resyncId, slot, ok }, hostSlot);
      }
    };
    if (ev.type === 'received' && ev.fromSlot === gs.hostSlot) {
      void this.o.core.installResyncSnapshot(gs.targetFrame, ev.payload).then((ok) => {
        if (this.disposed || this.guest !== gs) return;
        sendAck(ok);
        if (!ok) this.endSession('guest', 'snapshot install failed');
      });
    } else if (ev.type === 'hash-mismatch' || (ev.type === 'cancelled' && ev.role === 'receiver')) {
      sendAck(false);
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
  opts: Omit<ResyncCoordinatorOptions, 'getResyncMode' | 'onResyncCompleted' | 'nowMs' | 'readyTimeoutMs'> & {
    readonly doc: Document;
  },
): ResyncCoordinator {
  const el = (id: string) => opts.doc.getElementById(id);
  const [rawSel, banner, rawBtn] = [el(PLAY_IDS.optResync), el(PLAY_IDS.desyncBanner), el(PLAY_IDS.manualResyncBtn)];
  const sel = rawSel instanceof HTMLSelectElement ? rawSel : null;
  const btn = rawBtn instanceof HTMLButtonElement ? rawBtn : null;
  const coord = new ResyncCoordinator({
    ...opts,
    getResyncMode: () => (sel?.value && isHostResyncMode(sel.value) ? sel.value : 'manual'),
    onResyncCompleted: () => setShown(banner, false),
  });
  const onClick = (): void => void coord.requestManualResync();
  btn?.addEventListener('click', onClick);
  const orig = coord.dispose.bind(coord);
  coord.dispose = (): void => (btn?.removeEventListener('click', onClick), orig());
  return coord;
}
