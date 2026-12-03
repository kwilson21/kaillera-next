import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import { SeededRng } from './local-fake-transport.ts';
import type { TransportAdapter, TransportPath } from './transport-iface.ts';

export interface NetsimOptions {
  readonly enabled: boolean;
  readonly dropRate: number;
  readonly delayMs: number;
  readonly jitterMs: number;
  readonly seed?: number;
}

/**
 * Extracted dev _knNetsim transport wrapper (ADR v3.1 D19).
 * Wraps any TransportAdapter cleanly without exposing window.* globals.
 */
export class NetsimTransportWrapper implements TransportAdapter {
  readonly localSlot: number;
  private readonly inner: TransportAdapter;
  private readonly rng: SeededRng;
  private options: NetsimOptions;
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(inner: TransportAdapter, options: NetsimOptions) {
    this.inner = inner;
    this.localSlot = inner.localSlot;
    this.options = options;
    this.rng = new SeededRng(options.seed ?? 0x64657631);
  }

  configure(options: NetsimOptions): void {
    this.options = options;
  }

  getActivePath(): TransportPath {
    return this.inner.getActivePath();
  }

  getRttMs(remoteSlot: number): number {
    return this.inner.getRttMs(remoteSlot) + (this.options.enabled ? this.options.delayMs * 2 : 0);
  }

  sendInputs(payload: Uint8Array, targetSlot?: number): void {
    if (!this.options.enabled) {
      this.inner.sendInputs(payload, targetSlot);
      return;
    }
    if (this.options.dropRate > 0 && this.rng.nextFloat() < this.options.dropRate) {
      return;
    }
    const jitter = this.options.jitterMs > 0 ? this.rng.nextInt(this.options.jitterMs + 1) : 0;
    const totalDelay = this.options.delayMs + jitter;
    if (totalDelay <= 0) {
      this.inner.sendInputs(payload, targetSlot);
      return;
    }
    const copy = new Uint8Array(payload);
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      this.inner.sendInputs(copy, targetSlot);
    }, totalDelay);
    this.pendingTimers.add(timer);
  }

  sendControl(message: ControlMessage, targetSlot?: number): void {
    this.inner.sendControl(message, targetSlot);
  }

  onInputs(handler: (fromSlot: number, payload: Uint8Array) => void): () => void {
    return this.inner.onInputs(handler);
  }

  onControl(handler: (fromSlot: number, message: ControlMessage) => void): () => void {
    return this.inner.onControl(handler);
  }

  switchPath(path: TransportPath): void {
    this.inner.switchPath(path);
  }

  close(): void {
    for (const timer of this.pendingTimers) clearTimeout(timer);
    this.pendingTimers.clear();
    this.inner.close();
  }
}
