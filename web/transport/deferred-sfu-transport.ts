import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { TransportAdapter, TransportPath } from '../netcode/transport-iface.ts';
import type { SfuProviderKind, SfuSessionCredentials, SfuTransportAdapter } from './sfu-adapter.ts';

export type SfuTransportFactory = (provider: SfuProviderKind, localSlot: number) => Promise<SfuTransportAdapter>;

/**
 * Slot-aware SFU transport proxy that defers concrete adapter creation and connection
 * until RoomDO assigns an authoritative `localSlot` in `RoomView`.
 */
export class DeferredSfuTransport implements TransportAdapter {
  private readonly inputHandlers = new Set<(fromSlot: number, payload: Uint8Array) => void>();
  private readonly controlHandlers = new Set<(fromSlot: number, message: ControlMessage) => void>();
  private inner: SfuTransportAdapter | null = null;
  private innerUnsubs: Array<() => void> = [];
  private boundSlot = 0;
  private connectGen = 0;
  private closed = false;

  get localSlot(): number {
    return this.boundSlot;
  }

  getActivePath(): TransportPath {
    return this.inner?.getActivePath() ?? 'sfu';
  }

  getRttMs(remoteSlot: number): number {
    return this.inner?.getRttMs(remoteSlot) ?? 40;
  }

  isConnected(): boolean {
    return this.inner?.getState() === 'connected';
  }

  async attachAndConnect(
    slot: number,
    credentials: SfuSessionCredentials,
    factory: SfuTransportFactory,
  ): Promise<boolean> {
    if (this.closed) return false;
    const gen = ++this.connectGen;
    this.teardownInner();
    this.boundSlot = slot;

    const adapter = await factory(credentials.provider, slot);
    if (this.closed || this.connectGen !== gen) {
      adapter.close();
      return false;
    }

    this.inner = adapter;
    this.innerUnsubs = [
      adapter.onInputs((fromSlot, payload) => {
        for (const h of this.inputHandlers) h(fromSlot, payload);
      }),
      adapter.onControl((fromSlot, msg) => {
        for (const h of this.controlHandlers) h(fromSlot, msg);
      }),
    ];

    try {
      await adapter.connect(credentials);
    } catch (err) {
      if (this.connectGen === gen) {
        this.teardownInner();
      }
      throw err;
    }

    if (this.closed || this.connectGen !== gen) {
      this.teardownInner();
      return false;
    }
    return true;
  }

  sendInputs(payload: Uint8Array, targetSlot?: number): void {
    this.inner?.sendInputs(payload, targetSlot);
  }

  sendControl(message: ControlMessage, targetSlot?: number): void {
    this.inner?.sendControl(message, targetSlot);
  }

  onInputs(handler: (fromSlot: number, payload: Uint8Array) => void): () => void {
    this.inputHandlers.add(handler);
    return () => {
      this.inputHandlers.delete(handler);
    };
  }

  onControl(handler: (fromSlot: number, message: ControlMessage) => void): () => void {
    this.controlHandlers.add(handler);
    return () => {
      this.controlHandlers.delete(handler);
    };
  }

  switchPath(path: TransportPath): void {
    this.inner?.switchPath(path);
  }

  close(): void {
    this.closed = true;
    this.connectGen += 1;
    this.teardownInner();
  }

  private teardownInner(): void {
    const unsubs = this.innerUnsubs;
    this.innerUnsubs = [];
    for (const u of unsubs) u();
    const prev = this.inner;
    this.inner = null;
    prev?.close();
  }
}
