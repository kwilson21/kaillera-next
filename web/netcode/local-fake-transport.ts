import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { TransportAdapter, TransportPath } from './transport-iface.ts';

export interface FakeLinkProfile {
  readonly baseLatencyFrames: number;
  readonly jitterFrames: number;
  readonly lossRate: number;
}

interface QueuedInput {
  readonly deliverAtTick: number;
  readonly fromSlot: number;
  readonly toSlot: number;
  readonly payload: Uint8Array;
}

interface QueuedControl {
  readonly deliverAtTick: number;
  readonly fromSlot: number;
  readonly toSlot: number;
  readonly message: ControlMessage;
}

/** Deterministic xorshift32 PRNG for reproducible DST and /demo.html runs. */
export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0 || 0x9e3779b9;
  }

  nextUint32(): number {
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state;
  }

  nextFloat(): number {
    return this.nextUint32() / 0x100000000;
  }

  nextInt(maxExclusive: number): number {
    if (maxExclusive <= 1) return 0;
    return this.nextUint32() % maxExclusive;
  }
}

/**
 * Deterministic in-memory LocalFakeTransport hub (ADR v3.1 Phase 1A, D20).
 * Drives both the 10,000-match DST suite and /demo.html.
 */
export class LocalFakeNetwork {
  readonly rng: SeededRng;
  private tick = 0;
  private profile: FakeLinkProfile;
  private readonly peers = new Map<number, FakePeerEndpoint>();
  private readonly disconnectedSlots = new Set<number>();
  private readonly inputQueue: QueuedInput[] = [];
  private readonly controlQueue: QueuedControl[] = [];

  constructor(seed: number, profile: FakeLinkProfile) {
    this.rng = new SeededRng(seed);
    this.profile = profile;
  }

  setProfile(profile: FakeLinkProfile): void {
    this.profile = profile;
  }

  createPeer(slot: number): TransportAdapter {
    const peer = new FakePeerEndpoint(this, slot);
    this.peers.set(slot, peer);
    return peer;
  }

  disconnectPeer(slot: number): void {
    this.disconnectedSlots.add(slot);
  }

  reconnectPeer(slot: number): void {
    this.disconnectedSlots.delete(slot);
  }

  enqueueInput(fromSlot: number, payload: Uint8Array, targetSlot?: number): void {
    if (this.disconnectedSlots.has(fromSlot)) return;
    for (const toSlot of this.peers.keys()) {
      if (toSlot === fromSlot) continue;
      if (targetSlot !== undefined && toSlot !== targetSlot) continue;
      if (this.disconnectedSlots.has(toSlot)) continue;
      if (this.profile.lossRate > 0 && this.rng.nextFloat() < this.profile.lossRate) continue;
      const jitter = this.profile.jitterFrames > 0 ? this.rng.nextInt(this.profile.jitterFrames + 1) : 0;
      const deliverAtTick = this.tick + this.profile.baseLatencyFrames + jitter;
      this.inputQueue.push({ deliverAtTick, fromSlot, toSlot, payload });
    }
  }

  enqueueControl(fromSlot: number, message: ControlMessage, targetSlot?: number): void {
    if (this.disconnectedSlots.has(fromSlot)) return;
    for (const toSlot of this.peers.keys()) {
      if (toSlot === fromSlot) continue;
      if (targetSlot !== undefined && toSlot !== targetSlot) continue;
      if (this.disconnectedSlots.has(toSlot)) continue;
      // Control channel is reliable & ordered: never drops while connected.
      const deliverAtTick = this.tick + Math.max(1, this.profile.baseLatencyFrames);
      this.controlQueue.push({ deliverAtTick, fromSlot, toSlot, message });
    }
  }

  /** Advance network clock by 1 tick (16.67ms) and deliver all due packets. */
  stepNetwork(): void {
    this.tick += 1;

    let remainingInputs = 0;
    for (let i = 0; i < this.inputQueue.length; i += 1) {
      const item = this.inputQueue[i]!;
      if (item.deliverAtTick <= this.tick) {
        if (!this.disconnectedSlots.has(item.toSlot)) {
          this.peers.get(item.toSlot)?.deliverInput(item.fromSlot, item.payload);
        }
      } else {
        this.inputQueue[remainingInputs++] = item;
      }
    }
    this.inputQueue.length = remainingInputs;

    let remainingControl = 0;
    for (let i = 0; i < this.controlQueue.length; i += 1) {
      const item = this.controlQueue[i]!;
      if (item.deliverAtTick <= this.tick) {
        if (!this.disconnectedSlots.has(item.toSlot)) {
          this.peers.get(item.toSlot)?.deliverControl(item.fromSlot, item.message);
        }
      } else {
        this.controlQueue[remainingControl++] = item;
      }
    }
    this.controlQueue.length = remainingControl;
  }

  getEstimatedRttMs(): number {
    return Math.round(this.profile.baseLatencyFrames * 2 * 16.667);
  }
}

class FakePeerEndpoint implements TransportAdapter {
  readonly localSlot: number;
  private readonly net: LocalFakeNetwork;
  private activePath: TransportPath = 'sfu';
  private readonly inputHandlers = new Set<(fromSlot: number, payload: Uint8Array) => void>();
  private readonly controlHandlers = new Set<(fromSlot: number, message: ControlMessage) => void>();

  constructor(net: LocalFakeNetwork, slot: number) {
    this.net = net;
    this.localSlot = slot;
  }

  getActivePath(): TransportPath {
    return this.activePath;
  }

  getRttMs(_remoteSlot: number): number {
    return this.net.getEstimatedRttMs();
  }

  sendInputs(payload: Uint8Array, targetSlot?: number): void {
    this.net.enqueueInput(this.localSlot, payload, targetSlot);
  }

  sendControl(message: ControlMessage, targetSlot?: number): void {
    this.net.enqueueControl(this.localSlot, message, targetSlot);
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
    this.activePath = path;
  }

  close(): void {
    this.inputHandlers.clear();
    this.controlHandlers.clear();
  }

  deliverInput(fromSlot: number, payload: Uint8Array): void {
    for (const h of this.inputHandlers) h(fromSlot, payload);
  }

  deliverControl(fromSlot: number, message: ControlMessage): void {
    for (const h of this.controlHandlers) h(fromSlot, message);
  }
}
