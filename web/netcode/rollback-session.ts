import {
  GGPO_HARD_THROTTLE_OFFSET,
  GGPO_SOFT_THROTTLE_OFFSET,
  MAX_DELAY,
  MAX_VISIBLE_RB,
  REDUNDANCY_K,
  inputTagEdge,
} from '../../shared/constants.ts';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import {
  NEUTRAL_INPUT,
  decodeInputPacket,
  encodeInputPacket,
  inputsEqual,
  type N64Input,
} from '../../shared/protocol/wire-codec.ts';
import { validateAdmissionBundle, type AdmissionBundle } from './admission.ts';
import { ConfirmedTracker } from './confirmed-tracker.ts';
import { SnapshotRing } from './snapshot-ring.ts';
import type {
  CoreSnapshot,
  DesyncNotice,
  RollbackSessionConfig,
  RollbackStats,
  SimulationCore,
  TickAction,
} from './rollback-types.ts';
import type { TransportAdapter } from './transport-iface.ts';
export type * from './rollback-types.ts';

/**
 * DOM-free Rollback Netcode Coordinator (ADR v3.1 D7, D13, D14, D18).
 * - Fixed delay per attempt
 * - 12-slot full-copy snapshot ring
 * - Exact stick matching (zero tolerance)
 * - No mid-match auto-resync (emits non-blocking DesyncNotice + opt-in manual resync)
 */
export class RollbackSession {
  readonly attemptId: number;
  readonly localSlot: number;
  readonly delay: number;
  readonly tracker: ConfirmedTracker;
  readonly stats: RollbackStats = {
    rollbacks: 0,
    replayFrames: 0,
    maxRollbackDepth: 0,
    edgeStalls: 0,
    hardThrottles: 0,
    desyncNotices: 0,
    packetsDecoded: 0,
    packetsRejected: 0,
  };

  private readonly core: SimulationCore;
  private readonly transport: TransportAdapter;
  private readonly activeSlots: number[];
  private readonly hashCadence: number;
  private readonly edgeStallDeadlineMs: number;
  private readonly onDesyncNotice: ((notice: DesyncNotice) => void) | undefined;
  private readonly mutantSkipTagSeed: boolean;
  private readonly snapshots = new SnapshotRing();
  private readonly scratchFrameInputs = new Map<number, N64Input>();
  private readonly lastPredicted: Array<N64Input> = [NEUTRAL_INPUT, NEUTRAL_INPUT, NEUTRAL_INPUT, NEUTRAL_INPUT];
  private readonly confirmedHashes = new Map<number, { readonly rdramHash: number; readonly cpuHash: number }>();
  private readonly publishedHashFrames = new Set<number>();
  private pendingRollbackFrame: number | null = null;
  private edgeStallStartedAtMs: number | null = null;
  private lastSentInputFrame = -1;
  private unsubInputs: (() => void) | null = null;
  private unsubControl: (() => void) | null = null;

  constructor(core: SimulationCore, transport: TransportAdapter, config: RollbackSessionConfig) {
    if (!Number.isInteger(config.delay) || config.delay < 0 || config.delay > MAX_DELAY) {
      throw new RangeError(`delay ${config.delay} outside [0, ${MAX_DELAY}]`);
    }
    if (
      (config.activeSlots.length === 1 && config.delay !== 0) ||
      (config.activeSlots.length > 1 && config.delay < 1)
    ) {
      throw new RangeError(`Invalid delay ${config.delay} for ${config.activeSlots.length} slot(s)`);
    }
    this.core = core;
    this.transport = transport;
    this.attemptId = config.attemptId;
    this.localSlot = config.localSlot;
    this.delay = config.delay;
    this.activeSlots = [...config.activeSlots];
    this.hashCadence = config.hashCadenceFrames ?? 30;
    this.edgeStallDeadlineMs = Math.max(1000, config.edgeStallDeadlineMs ?? 10_000);
    this.onDesyncNotice = config.onDesyncNotice;
    this.mutantSkipTagSeed = config.mutantSkipTagSeed ?? false;
    this.tracker = new ConfirmedTracker(config.attemptId, config.localSlot, config.activeSlots, -1);

    // Seed initial delay frames [0 .. delay - 1] with neutral input for all slots.
    for (let f = 0; f < this.delay; f += 1) {
      for (const slot of this.activeSlots) {
        this.tracker.recordInput(slot, f, NEUTRAL_INPUT);
      }
    }
    this.saveRingSnapshot(this.core.getFrame());

    this.unsubInputs = this.transport.onInputs((fromSlot, payload) => this.handleInputPacket(fromSlot, payload));
    this.unsubControl = this.transport.onControl((fromSlot, msg) => this.handleControlMessage(fromSlot, msg));
  }

  /**
   * D18 Unified Admission Install: loads confirmed snapshot + contiguous tail + seeded applied_tag_frame
   * strictly BEFORE resuming live stepping.
   */
  installAdmission(bundle: AdmissionBundle): boolean {
    if (bundle.attemptId !== this.attemptId || bundle.delay !== this.delay) return false;
    const check = validateAdmissionBundle(bundle, this.core.coreBuildId);
    if (!check.ok) return false;

    this.snapshots.clear();
    this.pendingRollbackFrame = null;
    this.edgeStallStartedAtMs = null;

    this.core.loadSnapshot(bundle.snapshotBytes, bundle.snapshotFrame);
    this.saveRingSnapshot(bundle.snapshotFrame);

    if (!this.mutantSkipTagSeed) {
      for (const [frame, tag] of bundle.appliedTagFrames) {
        this.snapshots.setAppliedTag(frame, tag);
      }
    }

    const bundleSlotSet = new Set(bundle.activeSlots);
    for (const slot of this.activeSlots) {
      this.tracker.addSlot(slot, bundle.snapshotFrame - 1);
      // Seed joining slots not present in bundle up through admissionFrame + delay - 1.
      if (!bundleSlotSet.has(slot)) {
        for (let f = bundle.snapshotFrame; f < bundle.admissionFrame + this.delay; f += 1) {
          this.tracker.recordInput(slot, f, NEUTRAL_INPUT);
        }
      }
    }
    for (const slot of bundle.activeSlots) {
      if (!this.activeSlots.includes(slot)) {
        this.activeSlots.push(slot);
        this.tracker.addSlot(slot, bundle.snapshotFrame - 1);
      }
    }
    for (const entry of bundle.inputTail) {
      this.tracker.recordInput(entry.slot, entry.frame, entry.input);
    }

    // Fast-forward deterministically over contiguous confirmed tail [H .. admissionFrame - 1].
    for (let f = bundle.snapshotFrame; f < bundle.admissionFrame; f += 1) {
      const inputs = new Map<number, N64Input>();
      for (const slot of bundle.activeSlots) {
        inputs.set(slot, this.tracker.getInput(slot, f) ?? NEUTRAL_INPUT);
      }
      this.recordAppliedFrame(f, inputs);
      this.core.stepFrame(inputs, true);
      this.saveRingSnapshot(f + 1);
    }
    this.lastSentInputFrame = bundle.admissionFrame + this.delay - 1;
    return true;
  }

  /** Admit a newly joined remote slot cleanly at `admissionFrame` with neutral delay seed. */
  admitRemoteSlot(slot: number, admissionFrame: number): void {
    if (!this.activeSlots.includes(slot)) this.activeSlots.push(slot);
    this.tracker.addSlot(slot, admissionFrame - 1);
    for (let f = admissionFrame; f < admissionFrame + this.delay; f += 1) {
      this.tracker.recordInput(slot, f, NEUTRAL_INPUT);
    }
    if (admissionFrame < this.core.getFrame()) {
      this.scheduleRollback(admissionFrame);
    }
  }

  /** Export a unified AdmissionBundle from the latest confirmed ring slot (D18). */
  exportAdmissionBundle(): AdmissionBundle | null {
    const head = this.core.getFrame();
    if (this.pendingRollbackFrame !== null) {
      const target = this.pendingRollbackFrame;
      this.pendingRollbackFrame = null;
      if (target < head) this.executeReplay(target, head);
    }
    const confirmed = this.tracker.getLocalConfirmedFrame();
    const targetFrame = Math.max(0, Math.min(head, confirmed));
    const bestSnap = this.snapshots.findLatestAtOrBefore(targetFrame);
    if (!bestSnap) return null;

    const appliedTags: Array<readonly [number, number]> = [];
    for (let f = Math.max(0, bestSnap.frame - this.delay); f <= bestSnap.frame; f += 1) {
      appliedTags.push([f, this.snapshots.getAppliedTag(f) ?? f]);
    }

    const tail: Array<{ slot: number; frame: number; input: N64Input }> = [];
    for (let f = bestSnap.frame; f < targetFrame; f += 1) {
      for (const slot of this.activeSlots) {
        const inp = this.tracker.getInput(slot, f);
        if (!inp) return null;
        tail.push({ slot, frame: f, input: inp });
      }
    }

    return {
      attemptId: this.attemptId,
      coreBuildId: this.core.coreBuildId,
      snapshotFrame: bestSnap.frame,
      admissionFrame: targetFrame,
      delay: this.delay,
      activeSlots: [...this.activeSlots],
      snapshotBytes: bestSnap.bytes,
      appliedTagFrames: appliedTags,
      inputTail: tail,
    };
  }

  /** Author local input for current frame + delay, run any needed rollback replay, and step 1 frame. */
  tick(localInput: N64Input, nowMs: number = Date.now()): TickAction {
    const currentFrame = this.core.getFrame();
    const inputFrame = currentFrame + this.delay;

    if (inputFrame > this.lastSentInputFrame) {
      this.tracker.recordInput(this.localSlot, inputFrame, localInput);
      this.lastSentInputFrame = inputFrame;
      this.sendRedundantInputs(inputFrame);
    }

    let didReplay = false;
    if (this.pendingRollbackFrame !== null) {
      const target = this.pendingRollbackFrame;
      this.pendingRollbackFrame = null;
      if (target < currentFrame) {
        this.executeReplay(target, currentFrame);
        didReplay = true;
      }
    }

    const confirmed = this.tracker.getLocalConfirmedFrame();
    const frameAdv = currentFrame - confirmed;
    if (frameAdv > MAX_VISIBLE_RB || inputTagEdge(currentFrame, this.delay) > confirmed) {
      this.stats.edgeStalls += 1;
      if (this.edgeStallStartedAtMs === null) this.edgeStallStartedAtMs = nowMs;
      if (nowMs - this.edgeStallStartedAtMs >= this.edgeStallDeadlineMs) {
        return 'stalled-timeout';
      }
      this.requestMissingGaps(currentFrame);
      return 'stalled-edge';
    }

    if (this.activeSlots.length > 1 && frameAdv >= this.delay + GGPO_HARD_THROTTLE_OFFSET) {
      this.stats.hardThrottles += 1;
      this.requestMissingGaps(currentFrame);
      return 'throttled-hard';
    }
    if (this.activeSlots.length > 1 && frameAdv >= this.delay + GGPO_SOFT_THROTTLE_OFFSET) {
      // Soft pacing hint: caller may sleep 1-2ms; simulation still steps cleanly.
    }

    this.edgeStallStartedAtMs = null;
    const inputs = this.resolveInputsForFrame(currentFrame);
    this.recordAppliedFrame(currentFrame, inputs);
    this.snapshots.setAppliedTag(currentFrame, currentFrame - this.delay);
    this.core.stepFrame(inputs, false);
    this.saveRingSnapshot(currentFrame + 1);
    this.publishConfirmedHashes();

    return didReplay ? 'replayed-and-stepped' : 'stepped';
  }

  applySealFrame(departedSlot: number, sealFrame: number): void {
    const prevContig = this.tracker.getHighestContiguous(departedSlot);
    this.tracker.applySealFrame(departedSlot, sealFrame);
    // If any already-simulated frame >= sealFrame used non-neutral prediction, trigger rollback.
    const current = this.core.getFrame();
    for (let f = sealFrame; f < current; f += 1) {
      const applied = this.getAppliedInput(f, departedSlot);
      if (applied && !inputsEqual(applied, NEUTRAL_INPUT)) {
        this.scheduleRollback(f);
        break;
      }
    }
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

  getAppliedTagFrame(frame: number): number | undefined {
    return this.snapshots.getAppliedTag(frame);
  }

  /** Read-only ring lookup for confirmed-frame verification and /demo.html seek lab. */
  getRingSnapshot(frame: number): CoreSnapshot | undefined {
    return this.snapshots.get(frame);
  }

  destroy(): void {
    this.unsubInputs?.();
    this.unsubControl?.();
    this.unsubInputs = null;
    this.unsubControl = null;
  }

  private resolveInputsForFrame(frame: number): Map<number, N64Input> {
    const out = this.scratchFrameInputs;
    out.clear();
    for (let i = 0; i < this.activeSlots.length; i += 1) {
      const slot = this.activeSlots[i]!;
      const real = this.tracker.getInput(slot, frame);
      if (real) {
        this.lastPredicted[slot] = real;
        out.set(slot, real);
      } else {
        out.set(slot, this.lastPredicted[slot] ?? NEUTRAL_INPUT);
      }
    }
    return out;
  }

  private getAppliedInput(frame: number, slot: number): N64Input | undefined {
    return this.snapshots.getApplied(frame, slot);
  }

  private executeReplay(fromFrame: number, toFrame: number): void {
    const snap = this.snapshots.get(fromFrame);
    if (!snap) return;
    const depth = toFrame - fromFrame;
    this.stats.rollbacks += 1;
    this.stats.replayFrames += depth;
    if (depth > this.stats.maxRollbackDepth) this.stats.maxRollbackDepth = depth;

    // Rebuild per-slot prediction state as of fromFrame - 1 so future inputs never leak backward.
    for (let i = 0; i < this.activeSlots.length; i += 1) {
      const slot = this.activeSlots[i]!;
      let pred: N64Input = NEUTRAL_INPUT;
      for (let k = fromFrame - 1; k >= Math.max(0, fromFrame - 32); k -= 1) {
        const prev = this.tracker.getInput(slot, k) ?? this.getAppliedInput(k, slot);
        if (prev) {
          pred = prev;
          break;
        }
      }
      this.lastPredicted[slot] = pred;
    }

    this.core.loadSnapshot(snap.bytes, fromFrame);
    for (let f = fromFrame; f < toFrame; f += 1) {
      const inputs = this.resolveInputsForFrame(f);
      this.recordAppliedFrame(f, inputs);
      this.core.stepFrame(inputs, true);
      this.saveRingSnapshot(f + 1);
    }
  }

  private requestMissingGaps(currentFrame: number): void {
    for (const slot of this.activeSlots) {
      if (slot === this.localSlot || this.tracker.getSealFrame(slot) >= 0) continue;
      const missingFrom = this.tracker.getHighestContiguous(slot) + 1;
      if (missingFrom <= currentFrame) {
        this.transport.sendControl(
          {
            type: 'gap-ask',
            attemptId: this.attemptId,
            targetSlot: slot,
            fromFrame: missingFrom,
            toFrame: Math.min(missingFrom + REDUNDANCY_K - 1, currentFrame + this.delay),
          },
          slot,
        );
      }
    }
  }

  private scheduleRollback(frame: number): void {
    if (this.pendingRollbackFrame === null || frame < this.pendingRollbackFrame) {
      this.pendingRollbackFrame = frame;
    }
  }

  private handleInputPacket(fromSlot: number, payload: Uint8Array): void {
    const decoded = decodeInputPacket(payload);
    if (!decoded.ok) {
      this.stats.packetsRejected += 1;
      return;
    }
    const pkt = decoded.packet;
    if (pkt.attemptId !== this.attemptId || pkt.slot !== fromSlot) {
      this.stats.packetsRejected += 1;
      return;
    }
    this.stats.packetsDecoded += 1;
    this.tracker.recordPeerAck(pkt.slot, pkt.ackFrame);

    const current = this.core.getFrame();
    for (let i = 0; i < pkt.frames.length; i += 1) {
      const frame = pkt.startFrame - i;
      const input = pkt.frames[i];
      if (input && frame >= 0) this.ingestRemoteInput(pkt.slot, frame, input, current);
    }
  }

  private ingestRemoteInput(slot: number, frame: number, input: N64Input, current: number): void {
    if (!this.tracker.recordInput(slot, frame, input) || frame >= current) return;
    const applied = this.getAppliedInput(frame, slot);
    if (applied && !inputsEqual(applied, input)) this.scheduleRollback(frame);
  }

  private handleControlMessage(fromSlot: number, msg: ControlMessage): void {
    if (msg.attemptId !== this.attemptId) return;
    if (msg.type === 'gap-ask' && msg.targetSlot === this.localSlot) {
      const frames: N64Input[] = [];
      let newest = -1;
      for (let f = msg.toFrame; f >= msg.fromFrame && frames.length < REDUNDANCY_K; f -= 1) {
        const inp = this.tracker.getInput(this.localSlot, f);
        if (!inp) continue;
        if (newest < 0) newest = f;
        frames.push(inp);
      }
      if (newest >= 0 && frames.length > 0) {
        this.transport.sendInputs(
          encodeInputPacket({
            version: 2,
            attemptId: this.attemptId,
            slot: this.localSlot,
            startFrame: newest,
            ackFrame: this.tracker.getLocalConfirmedFrame(),
            frames,
          }),
          fromSlot,
        );
      }
    } else if (msg.type === 'confirmed-hash') {
      const local = this.confirmedHashes.get(msg.frame);
      if (local && (local.rdramHash !== msg.rdramHash || local.cpuHash !== msg.cpuHash)) {
        this.stats.desyncNotices += 1;
        this.onDesyncNotice?.({
          attemptId: this.attemptId,
          frame: msg.frame,
          localRdramHash: local.rdramHash,
          remoteRdramHash: msg.rdramHash,
          remoteSlot: fromSlot,
        });
      }
    } else if (msg.type === 'seal-tail') {
      const current = this.core.getFrame();
      for (const [frame, tuple] of msg.inputs) {
        const inp: N64Input = { buttons: tuple[0], lx: tuple[1], ly: tuple[2], cx: tuple[3], cy: tuple[4] };
        this.ingestRemoteInput(msg.departedSlot, frame, inp, current);
      }
    }
  }

  private sendRedundantInputs(newestFrame: number): void {
    const frames: N64Input[] = [];
    for (let i = 0; i < REDUNDANCY_K && newestFrame - i >= 0; i += 1) {
      frames.push(this.tracker.getInput(this.localSlot, newestFrame - i) ?? NEUTRAL_INPUT);
    }
    const bytes = encodeInputPacket({
      version: 2,
      attemptId: this.attemptId,
      slot: this.localSlot,
      startFrame: newestFrame,
      ackFrame: this.tracker.getLocalConfirmedFrame(),
      frames,
    });
    this.transport.sendInputs(bytes);
  }

  private recordAppliedFrame(frame: number, inputs: ReadonlyMap<number, N64Input>): void {
    this.snapshots.recordApplied(frame, this.activeSlots, inputs);
  }

  private saveRingSnapshot(frame: number): void {
    this.snapshots.save(frame, this.core.saveSnapshot(), this.delay);
  }

  private publishConfirmedHashes(): void {
    const confirmed = this.tracker.getLocalConfirmedFrame();
    if (confirmed <= 0 || this.hashCadence <= 0) return;
    const bucket = Math.floor(confirmed / this.hashCadence) * this.hashCadence;
    if (bucket <= 0 || this.publishedHashFrames.has(bucket)) return;
    const snap = this.snapshots.get(bucket);
    if (!snap) return;
    this.publishedHashFrames.add(bucket);
    this.confirmedHashes.set(bucket, { rdramHash: snap.rdramHash, cpuHash: snap.cpuHash });
    this.transport.sendControl({
      type: 'confirmed-hash',
      attemptId: this.attemptId,
      slot: this.localSlot,
      frame: bucket,
      rdramHash: snap.rdramHash,
      cpuHash: snap.cpuHash,
    });
  }
}
