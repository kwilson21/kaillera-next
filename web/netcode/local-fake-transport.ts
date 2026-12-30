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
    const u = this.nextUint32();
    return (maxExclusive & (maxExclusive - 1)) === 0 ? u & (maxExclusive - 1) : u % maxExclusive;
  }
}

const WHEEL_SIZE = 16;
const WHEEL_MASK = WHEEL_SIZE - 1;

/**
 * Deterministic in-memory LocalFakeTransport hub (ADR v3.1 Phase 1A, D20).
 * Drives both the 10,000-match DST suite and /demo.html.
 */
export class LocalFakeNetwork {
  readonly rng: SeededRng;
  private tick = 0;
  private profile: FakeLinkProfile;
  private readonly peers: Array<FakePeerEndpoint | undefined> = Array.from({ length: 8 });
  private readonly peerSlots: number[] = [];
  private readonly disconnectedMask = new Uint8Array(8);
  private readonly wheelRoute: number[][] = Array.from({ length: WHEEL_SIZE }, () => []);
  private readonly wheelPayload: Uint8Array[][] = Array.from({ length: WHEEL_SIZE }, () => []);
  private readonly inputOverflow: QueuedInput[] = [];
  private inFlightInputs = 0;
  private delivering = false;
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
    if (!this.peers[slot]) this.peerSlots.push(slot);
    this.peers[slot] = peer;
    return peer;
  }

  disconnectPeer(slot: number): void {
    this.disconnectedMask[slot] = 1;
  }

  reconnectPeer(slot: number): void {
    this.disconnectedMask[slot] = 0;
  }

  enqueueInput(fromSlot: number, payload: Uint8Array, targetSlot?: number): void {
    if (this.disconnectedMask[fromSlot] === 1) return;
    const lossRate = this.profile.lossRate;
    const jitterFrames = this.profile.jitterFrames;
    const baseLatency = this.profile.baseLatencyFrames;
    for (let i = 0; i < this.peerSlots.length; i += 1) {
      const toSlot = this.peerSlots[i]!;
      if (toSlot === fromSlot) continue;
      if (targetSlot !== undefined && toSlot !== targetSlot) continue;
      if (this.disconnectedMask[toSlot] === 1) continue;
      if (lossRate > 0 && this.rng.nextFloat() < lossRate) continue;
      const jitter = jitterFrames > 0 ? this.rng.nextInt(jitterFrames + 1) : 0;
      const delay = baseLatency + jitter;
      if (delay < WHEEL_SIZE) {
        const targetTick = delay <= 0 ? (this.delivering ? this.tick : this.tick + 1) : this.tick + delay;
        const b = targetTick & WHEEL_MASK;
        this.wheelRoute[b]!.push((fromSlot << 3) | toSlot);
        this.wheelPayload[b]!.push(payload);
        this.inFlightInputs += 1;
      } else {
        this.inputOverflow.push({ deliverAtTick: this.tick + delay, fromSlot, toSlot, payload });
      }
    }
  }

  enqueueControl(fromSlot: number, message: ControlMessage, targetSlot?: number): void {
    if (this.disconnectedMask[fromSlot] === 1) return;
    const latency = Math.max(1, this.profile.baseLatencyFrames);
    for (let i = 0; i < this.peerSlots.length; i += 1) {
      const toSlot = this.peerSlots[i]!;
      if (toSlot === fromSlot) continue;
      if (targetSlot !== undefined && toSlot !== targetSlot) continue;
      if (this.disconnectedMask[toSlot] === 1) continue;
      // Control channel is reliable & ordered: never drops while connected.
      const deliverAtTick = this.tick + latency;
      this.controlQueue.push({ deliverAtTick, fromSlot, toSlot, message });
    }
  }

  /** Advance network clock by 1 tick (16.67ms) and deliver all due packets. */
  stepNetwork(): void {
    this.tick += 1;

    const b = this.tick & WHEEL_MASK;
    const routeArr = this.wheelRoute[b]!;
    const payloadArr = this.wheelPayload[b]!;
    if (routeArr.length > 0) {
      this.delivering = true;
      try {
        for (let i = 0; i < routeArr.length; i += 1) {
          const route = routeArr[i]!;
          const toSlot = route & 7;
          if (this.disconnectedMask[toSlot] !== 1) {
            this.peers[toSlot]?.deliverInput(route >>> 3, payloadArr[i]!);
          }
        }
      } finally {
        this.inFlightInputs -= routeArr.length;
        routeArr.length = 0;
        payloadArr.length = 0;
        this.delivering = false;
      }
    }

    if (this.inputOverflow.length > 0) {
      let remainingInputs = 0;
      for (let i = 0; i < this.inputOverflow.length; i += 1) {
        const item = this.inputOverflow[i]!;
        if (item.deliverAtTick <= this.tick) {
          if (this.disconnectedMask[item.toSlot] !== 1) {
            this.peers[item.toSlot]?.deliverInput(item.fromSlot, item.payload);
          }
        } else {
          this.inputOverflow[remainingInputs++] = item;
        }
      }
      this.inputOverflow.length = remainingInputs;
    }

    if (this.controlQueue.length > 0) {
      let remainingControl = 0;
      for (let i = 0; i < this.controlQueue.length; i += 1) {
        const item = this.controlQueue[i]!;
        if (item.deliverAtTick <= this.tick) {
          if (this.disconnectedMask[item.toSlot] !== 1) {
            this.peers[item.toSlot]?.deliverControl(item.fromSlot, item.message);
          }
        } else {
          this.controlQueue[remainingControl++] = item;
        }
      }
      this.controlQueue.length = remainingControl;
    }
  }

  getEstimatedRttMs(): number {
    return Math.round(this.profile.baseLatencyFrames * 2 * 16.667);
  }

  hasInFlight(): boolean {
    return this.inFlightInputs > 0 || this.inputOverflow.length > 0 || this.controlQueue.length > 0;
  }
}

class FakePeerEndpoint implements TransportAdapter {
  readonly localSlot: number;
  private readonly net: LocalFakeNetwork;
  private activePath: TransportPath = 'sfu';
  private readonly inputHandlers: Array<(fromSlot: number, payload: Uint8Array) => void> = [];
  private readonly controlHandlers: Array<(fromSlot: number, message: ControlMessage) => void> = [];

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
    if (!this.inputHandlers.includes(handler)) this.inputHandlers.push(handler);
    return () => {
      const idx = this.inputHandlers.indexOf(handler);
      if (idx >= 0) this.inputHandlers.splice(idx, 1);
    };
  }

  onControl(handler: (fromSlot: number, message: ControlMessage) => void): () => void {
    if (!this.controlHandlers.includes(handler)) this.controlHandlers.push(handler);
    return () => {
      const idx = this.controlHandlers.indexOf(handler);
      if (idx >= 0) this.controlHandlers.splice(idx, 1);
    };
  }

  switchPath(path: TransportPath): void {
    this.activePath = path;
  }

  close(): void {
    this.inputHandlers.length = 0;
    this.controlHandlers.length = 0;
  }

  deliverInput(fromSlot: number, payload: Uint8Array): void {
    for (let i = 0; i < this.inputHandlers.length; i += 1) {
      this.inputHandlers[i]!(fromSlot, payload);
    }
  }

  deliverControl(fromSlot: number, message: ControlMessage): void {
    for (let i = 0; i < this.controlHandlers.length; i += 1) {
      this.controlHandlers[i]!(fromSlot, message);
    }
  }
}
