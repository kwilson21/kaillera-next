import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { LocalFakeNetwork } from '../netcode/local-fake-transport.ts';
import {
  RollbackSession,
  type ConfirmedHashes,
  type CoreSnapshot,
  type SimulationCore,
} from '../netcode/rollback-session.ts';
import { MenuAutopilot } from './menu-autopilot.ts';
import { RingSeekLab, type SeekLabEntry } from './seek-lab.ts';
import { RollbackTimelineBuffer, type TimelinePoint } from './timeline.ts';

/**
 * Deterministic lightweight RAM simulator for `/demo.html` offline lab mode
 * when no ROM/WASM core is loaded yet. Exercises the real RollbackSession,
 * 12-slot RingSeekLab, RollbackTimelineBuffer, and live RAM slice inspection.
 */
class LabDeterministicCore implements SimulationCore {
  readonly coreBuildId = 'demo-lab-sim-v2';
  private frame = 0;
  private readonly rdram = new Uint32Array(256);

  getFrame(): number {
    return this.frame;
  }

  readRamWords(offsetWords: number, count: number): Uint32Array {
    const start = Math.max(0, Math.min(this.rdram.length, offsetWords));
    const end = Math.max(start, Math.min(this.rdram.length, start + count));
    return this.rdram.slice(start, end);
  }

  stepFrame(inputsBySlot: ReadonlyMap<number, N64Input>, _headless: boolean): void {
    this.frame += 1;
    let mix = (this.frame * 2654435761) >>> 0;
    for (const [slot, input] of inputsBySlot.entries()) {
      const idx = (slot * 16 + (this.frame % 16)) & 0xff;
      const prev = this.rdram[idx] ?? 0;
      const packed = ((input.buttons & 0xffff) << 16) | (((input.lx + 128) & 0xff) << 8) | ((input.ly + 128) & 0xff);
      const next = (Math.imul(prev ^ packed, 0x01000193) + mix) >>> 0;
      this.rdram[idx] = next;
      mix = (mix ^ next) >>> 0;
    }
    this.rdram[0] = this.frame >>> 0;
  }

  saveSnapshot(): CoreSnapshot {
    const bytes = new Uint8Array(this.rdram.byteLength);
    bytes.set(new Uint8Array(this.rdram.buffer, this.rdram.byteOffset, this.rdram.byteLength));
    const hashes = this.getConfirmedHashes();
    return { frame: this.frame, bytes, rdramHash: hashes.rdramHash, cpuHash: hashes.cpuHash };
  }

  loadSnapshot(bytes: Uint8Array, frame: number): void {
    const dst = new Uint8Array(this.rdram.buffer, this.rdram.byteOffset, this.rdram.byteLength);
    dst.set(bytes.subarray(0, dst.byteLength));
    this.frame = frame;
  }

  getConfirmedHashes(): ConfirmedHashes {
    let h = 0x811c9dc5;
    for (let i = 0; i < this.rdram.length; i += 1) {
      h = Math.imul(h ^ (this.rdram[i] ?? 0), 0x01000193) >>> 0;
    }
    return { rdramHash: h, cpuHash: (h ^ (this.frame * 31)) >>> 0 };
  }
}

export interface DemoLabSnapshot {
  readonly frameP0: number;
  readonly frameP1: number;
  readonly confirmedP0: number;
  readonly confirmedP1: number;
  readonly rollbacksP0: number;
  readonly desyncNotices: number;
  readonly ringEntries: readonly SeekLabEntry[];
  readonly timelineTail: readonly TimelinePoint[];
  readonly ramPreviewHex: string;
}

export interface DemoLabOptions {
  readonly delay?: number;
  readonly baseLatencyFrames?: number;
  readonly jitterFrames?: number;
  readonly lossRate?: number;
  readonly seed?: number;
}

/**
 * Pure-ESM `/demo.html` Lab Controller (zero `window.*` globals).
 */
export class DemoLabApp {
  private readonly net: LocalFakeNetwork;
  private readonly core0 = new LabDeterministicCore();
  private readonly core1 = new LabDeterministicCore();
  private readonly session0: RollbackSession;
  private readonly session1: RollbackSession;
  private readonly seekLab: RingSeekLab;
  private readonly timeline = new RollbackTimelineBuffer(300);
  readonly autopilot = new MenuAutopilot();
  private desyncNotices = 0;

  constructor(opts: DemoLabOptions = {}) {
    const delay = opts.delay ?? 2;
    this.net = new LocalFakeNetwork(opts.seed ?? 42, {
      baseLatencyFrames: opts.baseLatencyFrames ?? 2,
      jitterFrames: opts.jitterFrames ?? 1,
      lossRate: opts.lossRate ?? 0.02,
    });

    this.session0 = new RollbackSession(this.core0, this.net.createPeer(0), {
      attemptId: 1,
      localSlot: 0,
      activeSlots: [0, 1],
      delay,
      onDesyncNotice: () => {
        this.desyncNotices += 1;
      },
    });
    this.session1 = new RollbackSession(this.core1, this.net.createPeer(1), {
      attemptId: 1,
      localSlot: 1,
      activeSlots: [0, 1],
      delay,
      onDesyncNotice: () => {
        this.desyncNotices += 1;
      },
    });
    this.seekLab = new RingSeekLab(this.session0);
  }

  step(input0: N64Input, input1: N64Input): DemoLabSnapshot {
    this.net.stepNetwork();
    const prevReplays = this.session0.stats.replayFrames;
    const action0 = this.session0.tick(input0);
    this.session1.tick(input1);

    const frame = this.core0.getFrame();
    this.seekLab.recordFrame(frame);
    this.timeline.push({
      frame,
      action: action0,
      rollbackDepth: this.session0.stats.replayFrames - prevReplays,
    });

    return this.getSnapshot();
  }

  seekP0(frame: number): boolean {
    const snap = this.seekLab.getSnapshot(frame);
    if (!snap) return false;
    this.core0.loadSnapshot(snap.bytes, snap.frame);
    return true;
  }

  getSnapshot(): DemoLabSnapshot {
    const words = this.core0.readRamWords(0, 8);
    const hexParts: string[] = [];
    for (let i = 0; i < words.length; i += 1) {
      hexParts.push((words[i] ?? 0).toString(16).padStart(8, '0'));
    }
    const pts = this.timeline.getPoints();
    return {
      frameP0: this.core0.getFrame(),
      frameP1: this.core1.getFrame(),
      confirmedP0: this.session0.tracker.getLocalConfirmedFrame(),
      confirmedP1: this.session1.tracker.getLocalConfirmedFrame(),
      rollbacksP0: this.session0.stats.rollbacks,
      desyncNotices: this.desyncNotices,
      ringEntries: this.seekLab.listAvailableFrames(),
      timelineTail: pts.slice(-24),
      ramPreviewHex: hexParts.join(' '),
    };
  }

  dispose(): void {
    this.session0.destroy();
    this.session1.destroy();
  }
}

export function mountDemoLabDom(): DemoLabApp | null {
  if (typeof document === 'undefined') return null;
  const output = document.querySelector<HTMLElement>('#demo-lab-output');
  const stepBtn = document.querySelector<HTMLButtonElement>('#demo-step-btn');
  if (!output || !stepBtn) return null;

  const app = new DemoLabApp();
  const render = (snap: DemoLabSnapshot): void => {
    output.textContent = JSON.stringify(snap, null, 2);
  };

  render(app.getSnapshot());
  stepBtn.addEventListener('click', () => {
    const snap = app.step(
      { buttons: 0x8000, lx: 40, ly: 0, cx: 0, cy: 0 },
      { buttons: 0x4000, lx: -40, ly: 0, cx: 0, cy: 0 },
    );
    render(snap);
  });
  return app;
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    mountDemoLabDom();
  });
}
