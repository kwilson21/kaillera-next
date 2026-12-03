import { LOCKSTEP_ABSENT_BOUND_S, MAX_DELAY, REDUNDANCY_K } from '../../shared/constants.ts';
import {
  NEUTRAL_INPUT,
  decodeInputPacket,
  encodeInputPacket,
  type N64Input,
} from '../../shared/protocol/wire-codec.ts';
import { ConfirmedTracker } from './confirmed-tracker.ts';
import type { SimulationCore } from './rollback-session.ts';
import type { TransportAdapter } from './transport-iface.ts';

export interface LockstepTickResult {
  readonly status: 'stepped' | 'waiting' | 'absent-peer-timed-out';
  readonly missingSlots: readonly number[];
  readonly timedOutSlots: readonly number[];
}

/**
 * DOM-free Lockstep Mode (ADR v3.1 D10):
 * Advances ONLY after all active peers' real inputs arrive, with an explicit 5 s
 * wall-clock absent-peer bound (`LOCKSTEP_ABSENT_BOUND_S = 5`).
 */
export class LockstepSession {
  readonly attemptId: number;
  readonly localSlot: number;
  readonly delay: number;
  readonly tracker: ConfirmedTracker;

  private readonly core: SimulationCore;
  private readonly transport: TransportAdapter;
  private readonly activeSlots: number[];
  private readonly absentSinceMs = new Map<number, number>();
  private lastSentFrame = -1;
  private unsubInputs: (() => void) | null = null;
  private unsubControl: (() => void) | null = null;

  constructor(
    core: SimulationCore,
    transport: TransportAdapter,
    config: {
      readonly attemptId: number;
      readonly localSlot: number;
      readonly activeSlots: readonly number[];
      readonly delay: number;
    },
  ) {
    if (!Number.isInteger(config.delay) || config.delay < 0 || config.delay > MAX_DELAY) {
      throw new RangeError(`delay ${config.delay} outside [0, ${MAX_DELAY}]`);
    }
    this.core = core;
    this.transport = transport;
    this.attemptId = config.attemptId;
    this.localSlot = config.localSlot;
    this.delay = config.delay;
    this.activeSlots = [...config.activeSlots];
    this.tracker = new ConfirmedTracker(config.attemptId, config.localSlot, config.activeSlots, -1);

    for (let f = 0; f < this.delay; f += 1) {
      for (const slot of this.activeSlots) {
        this.tracker.recordInput(slot, f, NEUTRAL_INPUT);
      }
    }

    this.unsubInputs = this.transport.onInputs((fromSlot, payload) => {
      const decoded = decodeInputPacket(payload);
      if (!decoded.ok || decoded.packet.attemptId !== this.attemptId) return;
      const pkt = decoded.packet;
      if (pkt.slot !== fromSlot) return;
      this.tracker.recordPeerAck(pkt.slot, pkt.ackFrame);
      for (let i = 0; i < pkt.frames.length; i += 1) {
        const frame = pkt.startFrame - i;
        const inp = pkt.frames[i];
        if (inp && frame >= 0) this.tracker.recordInput(pkt.slot, frame, inp);
      }
    });

    this.unsubControl = this.transport.onControl((_fromSlot, msg) => {
      if (msg.attemptId !== this.attemptId || msg.type !== 'seal-tail') return;
      for (const [frame, tuple] of msg.inputs) {
        this.tracker.recordInput(msg.departedSlot, frame, {
          buttons: tuple[0],
          lx: tuple[1],
          ly: tuple[2],
          cx: tuple[3],
          cy: tuple[4],
        });
      }
    });
  }

  tick(localInput: N64Input, nowMs: number): LockstepTickResult {
    const currentFrame = this.core.getFrame();
    const inputFrame = currentFrame + this.delay;

    if (inputFrame > this.lastSentFrame) {
      this.tracker.recordInput(this.localSlot, inputFrame, localInput);
      this.lastSentFrame = inputFrame;
      const frames: N64Input[] = [];
      for (let i = 0; i < REDUNDANCY_K && inputFrame - i >= 0; i += 1) {
        frames.push(this.tracker.getInput(this.localSlot, inputFrame - i) ?? NEUTRAL_INPUT);
      }
      this.transport.sendInputs(
        encodeInputPacket({
          version: 2,
          attemptId: this.attemptId,
          slot: this.localSlot,
          startFrame: inputFrame,
          ackFrame: this.tracker.getLocalConfirmedFrame(),
          frames,
        }),
      );
    }

    const missingSlots: number[] = [];
    const timedOutSlots: number[] = [];
    const deadlineMs = LOCKSTEP_ABSENT_BOUND_S * 1000;

    for (const slot of this.activeSlots) {
      if (this.tracker.hasRealOrSealedInput(slot, currentFrame)) {
        this.absentSinceMs.delete(slot);
        continue;
      }
      missingSlots.push(slot);
      const started = this.absentSinceMs.get(slot);
      if (started === undefined) {
        this.absentSinceMs.set(slot, nowMs);
      } else if (nowMs - started >= deadlineMs) {
        timedOutSlots.push(slot);
      }
    }

    if (timedOutSlots.length > 0) {
      return { status: 'absent-peer-timed-out', missingSlots, timedOutSlots };
    }
    if (missingSlots.length > 0) {
      return { status: 'waiting', missingSlots, timedOutSlots };
    }

    const inputs = new Map<number, N64Input>();
    for (const slot of this.activeSlots) {
      inputs.set(slot, this.tracker.getInput(slot, currentFrame) ?? NEUTRAL_INPUT);
    }
    this.core.stepFrame(inputs, false);
    return { status: 'stepped', missingSlots: [], timedOutSlots: [] };
  }

  applySealFrame(departedSlot: number, sealFrame: number): void {
    const prevContig = this.tracker.getHighestContiguous(departedSlot);
    this.tracker.applySealFrame(departedSlot, sealFrame);
    this.absentSinceMs.delete(departedSlot);
    if (prevContig >= 0) {
      const tail = this.tracker.exportPreSealTail(departedSlot, Math.max(0, sealFrame - 512));
      if (tail.length > 0) {
        this.transport.sendControl({
          type: 'seal-tail',
          attemptId: this.attemptId,
          departedSlot,
          sealFrame,
          inputs: tail.map(([f, inp]) => [f, [inp.buttons, inp.lx, inp.ly, inp.cx, inp.cy]]),
        });
      }
    }
  }

  destroy(): void {
    this.unsubInputs?.();
    this.unsubControl?.();
    this.unsubInputs = null;
    this.unsubControl = null;
  }
}
