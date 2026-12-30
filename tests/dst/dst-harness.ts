import { NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';
import type { AdmissionBundle } from '../../web/netcode/admission.ts';
import { LocalFakeNetwork, SeededRng } from '../../web/netcode/local-fake-transport.ts';
import {
  RollbackSession,
  type ConfirmedHashes,
  type CoreSnapshot,
  type SimulationCore,
} from '../../web/netcode/rollback-session.ts';

export type DstScenario =
  | 'packet_loss'
  | 'jitter'
  | 'disconnect_reconnect'
  | 'late_join'
  | 'dual_path_switch'
  | 'solo_to_2p'
  | 'departed_slot_seal';

const CORE_BUILD_ID = 'a'.repeat(64);

/**
 * Lightweight bit-exact deterministic state core for 10,000-match DST (<5s budget).
 * Captures exact sensitivity to frame number, every player's buttons & analog axes,
 * snapshot save/restore, and rollback replay.
 */
export class DeterministicFakeCore implements SimulationCore {
  readonly coreBuildId = CORE_BUILD_ID;
  private frame = 0;
  private s0 = 0x13579bdf;
  private s1 = 0x2468ace0;
  private readonly snapPool: Uint8Array[];

  constructor() {
    const backing = new Uint8Array(16 * 12);
    this.snapPool = Array.from({ length: 16 }, (_, i) => backing.subarray(i * 12, (i + 1) * 12));
  }

  getFrame(): number {
    return this.frame;
  }

  stepFrame(inputsBySlot: ReadonlyMap<number, N64Input>, _headless: boolean): void {
    let h0 = (this.s0 ^ Math.imul(this.frame + 1, 0x9e3779b1)) >>> 0;
    let h1 = (this.s1 + Math.imul(this.frame + 7, 0x85ebca77)) >>> 0;
    for (let slot = 0; slot < 4; slot += 1) {
      const inp = inputsBySlot.get(slot) ?? NEUTRAL_INPUT;
      const packed = ((inp.buttons & 0xffff) | ((inp.lx & 0xff) << 16) | ((inp.ly & 0xff) << 24)) >>> 0;
      const cStick = (((inp.cx & 0xff) << 8) | (inp.cy & 0xff) | (slot << 20)) >>> 0;
      h0 = Math.imul(h0 ^ packed, 0x01000193) >>> 0;
      h1 = Math.imul((h1 + cStick) >>> 0, 0x27d4eb2d) >>> 0;
    }
    this.s0 = h0;
    this.s1 = h1;
    this.frame += 1;
  }

  saveSnapshot(): CoreSnapshot {
    const bytes = this.snapPool[this.frame & 15]!;
    const f = this.frame >>> 0;
    const s0 = this.s0 >>> 0;
    const s1 = this.s1 >>> 0;
    bytes[0] = (f >>> 24) & 0xff;
    bytes[1] = (f >>> 16) & 0xff;
    bytes[2] = (f >>> 8) & 0xff;
    bytes[3] = f & 0xff;
    bytes[4] = (s0 >>> 24) & 0xff;
    bytes[5] = (s0 >>> 16) & 0xff;
    bytes[6] = (s0 >>> 8) & 0xff;
    bytes[7] = s0 & 0xff;
    bytes[8] = (s1 >>> 24) & 0xff;
    bytes[9] = (s1 >>> 16) & 0xff;
    bytes[10] = (s1 >>> 8) & 0xff;
    bytes[11] = s1 & 0xff;
    return { frame: this.frame, bytes, rdramHash: this.s0, cpuHash: this.s1 };
  }

  loadSnapshot(bytes: Uint8Array, frame: number): void {
    this.frame = frame;
    this.s0 = ((bytes[4]! << 24) | (bytes[5]! << 16) | (bytes[6]! << 8) | bytes[7]!) >>> 0;
    this.s1 = ((bytes[8]! << 24) | (bytes[9]! << 16) | (bytes[10]! << 8) | bytes[11]!) >>> 0;
  }

  getConfirmedHashes(): ConfirmedHashes {
    return { rdramHash: this.s0, cpuHash: this.s1 };
  }
}

export interface DstMatchOptions {
  readonly frames?: number;
  readonly playerCount?: 2 | 3 | 4 | undefined;
  readonly delay?: number | undefined;
  readonly lossRate?: number | undefined;
  readonly jitterFrames?: number | undefined;
  readonly baseLatencyFrames?: number | undefined;
  readonly mutantSkipTagSeed?: boolean;
  readonly mutantCorruptSealFrame?: boolean;
  readonly directedProfile?: 'uniform' | 'micro_nudge' | 'burst_jitter';
}

export interface DstMatchOutcome {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly seed: number;
  readonly scenario: DstScenario;
  readonly finalFrame: number;
  readonly rollbacks: number;
  readonly maxRollbackDepth?: number | undefined;
}

function sampleInput(rng: SeededRng, prev: N64Input): N64Input {
  // 80% hold previous input (realistic RLE & gameplay bursts), 20% new stick/buttons
  if ((rng.nextUint32() & 7) !== 0) return prev;
  const r = rng.nextUint32();
  return {
    buttons: r & 0x3fff,
    lx: ((r >>> 14) & 0xff) - 128,
    ly: ((r >>> 22) & 0xff) - 128,
    cx: 0,
    cy: 0,
  };
}

export function runDstMatch(seed: number, scenario: DstScenario, opts: DstMatchOptions = {}): DstMatchOutcome {
  const totalFrames = opts.frames ?? 300;
  const rng = new SeededRng(seed);
  const lossRate =
    opts.lossRate ??
    (opts.directedProfile === 'burst_jitter'
      ? 0.08
      : scenario === 'packet_loss'
        ? 0.01 + rng.nextFloat() * 0.07
        : 0.02);
  const jitterFrames =
    opts.jitterFrames ??
    (opts.directedProfile === 'burst_jitter' ? 5 : scenario === 'jitter' ? 1 + rng.nextInt(3) : rng.nextInt(2));
  const baseLatencyFrames =
    opts.baseLatencyFrames ?? (opts.directedProfile === 'burst_jitter' ? 2 : 1 + rng.nextInt(2));
  const delay = scenario === 'solo_to_2p' ? 0 : (opts.delay ?? 2);
  const defaultCount = scenario === 'departed_slot_seal' ? 3 : 2;
  const playerCount =
    scenario === 'dual_path_switch' || scenario === 'solo_to_2p'
      ? 2
      : scenario === 'departed_slot_seal'
        ? Math.max(3, opts.playerCount ?? 3)
        : scenario === 'late_join'
          ? Math.min(3, opts.playerCount ?? 2)
          : (opts.playerCount ?? defaultCount);
  const slots = Array.from({ length: playerCount }, (_, idx) => idx);

  const net = new LocalFakeNetwork(seed ^ 0x55aa55aa, { baseLatencyFrames, jitterFrames, lossRate });
  const cores: Array<DeterministicFakeCore | undefined> = [undefined, undefined, undefined, undefined];
  const sessions: Array<RollbackSession | undefined> = [undefined, undefined, undefined, undefined];
  const transports: Array<ReturnType<LocalFakeNetwork['createPeer']> | undefined> = [
    undefined,
    undefined,
    undefined,
    undefined,
  ];
  const prevInputs: Array<N64Input | undefined> = [undefined, undefined, undefined, undefined];

  let desyncTriggered = false;
  const initialSlots = scenario === 'solo_to_2p' ? [0] : slots;

  for (const slot of initialSlots) {
    const core = new DeterministicFakeCore();
    const tr = net.createPeer(slot);
    const sess = new RollbackSession(core, tr, {
      attemptId: 1,
      localSlot: slot,
      activeSlots: initialSlots,
      delay,
      hashCadenceFrames: 60,
      mutantSkipTagSeed: opts.mutantSkipTagSeed ?? false,
      onDesyncNotice: () => {
        desyncTriggered = true;
      },
    });
    cores[slot] = core;
    transports[slot] = tr;
    sessions[slot] = sess;
    prevInputs[slot] = NEUTRAL_INPUT;
  }

  let activeSlots = [...initialSlots];
  let departedSlot: number | null = null;
  let admittedGuest = false;
  let simNowMs = 1_000_000;
  // Advance simulated wall-clock timers at 60 Hz on directed stress probes while keeping the 10k D20 sweep
  // deterministic without advancing wall-clock piggyback NACK/deadline timers (matching pre-PR #812 cadence).
  const simStepMs = opts.directedProfile && opts.directedProfile !== 'uniform' ? 1000 / 60 : 0;

  for (let tick = 0; tick < totalFrames + 40; tick += 1) {
    simNowMs += simStepMs;
    // Scenario events at deterministic mid-match points
    if (scenario === 'dual_path_switch' && tick === 80) {
      for (const tr of transports) tr?.switchPath('direct-1v1');
    } else if (scenario === 'dual_path_switch' && tick === 160) {
      for (const tr of transports) tr?.switchPath('sfu');
    } else if (scenario === 'disconnect_reconnect' && tick === 90) {
      net.disconnectPeer(1);
    } else if (scenario === 'disconnect_reconnect' && tick === 120) {
      net.reconnectPeer(1);
      const bundle = sessions[0]?.exportAdmissionBundle();
      if (bundle) {
        const installed = sessions[1]?.installAdmission(bundle) ?? false;
        if (!installed) {
          return {
            ok: false,
            reason: 'Reconnect admission install failed',
            seed,
            scenario,
            finalFrame: tick,
            rollbacks: 0,
          };
        }
        if (sessions[1]?.getAppliedTagFrame(bundle.snapshotFrame) === undefined) {
          return {
            ok: false,
            reason: 'Missing seeded applied_tag_frame after admission',
            seed,
            scenario,
            finalFrame: tick,
            rollbacks: 0,
          };
        }
      }
    } else if (scenario === 'late_join' && tick === 100 && !admittedGuest && activeSlots.length < 4) {
      admittedGuest = true;
      const targetSlot = activeSlots.length;
      const bundle = sessions[0]?.exportAdmissionBundle();
      if (bundle) {
        const core = new DeterministicFakeCore();
        const tr = net.createPeer(targetSlot);
        const sess = new RollbackSession(core, tr, {
          attemptId: 1,
          localSlot: targetSlot,
          activeSlots: [...activeSlots, targetSlot],
          delay: bundle.delay,
          hashCadenceFrames: 60,
          mutantSkipTagSeed: opts.mutantSkipTagSeed ?? false,
          onDesyncNotice: () => {
            desyncTriggered = true;
          },
        });
        if (!sess.installAdmission(bundle)) {
          return { ok: false, reason: 'Late-join admission failed', seed, scenario, finalFrame: tick, rollbacks: 0 };
        }
        if (sess.getAppliedTagFrame(bundle.snapshotFrame) === undefined) {
          return {
            ok: false,
            reason: 'Missing seeded applied_tag_frame on late join',
            seed,
            scenario,
            finalFrame: tick,
            rollbacks: 0,
          };
        }
        const hostSnap = sessions[0]?.getRingSnapshot(bundle.admissionFrame);
        const guestSnap = core.saveSnapshot();
        if (!hostSnap || hostSnap.rdramHash !== guestSnap.rdramHash || hostSnap.cpuHash !== guestSnap.cpuHash) {
          return {
            ok: false,
            reason: 'Admitted guest state diverged from host at admissionFrame',
            seed,
            scenario,
            finalFrame: tick,
            rollbacks: 0,
          };
        }
        // Keep admitted guest in simulation and notify existing slots of the admitted slot (re-anchor ONLY on genuine ring eviction).
        for (const existingSlot of activeSlots) {
          const existing = sessions[existingSlot];
          if (!existing) continue;
          if (!existing.admitRemoteSlot(targetSlot, bundle.admissionFrame)) {
            const existingCore = cores[existingSlot];
            const hostSess = sessions[0];
            if (
              existingSlot === 0 ||
              !existingCore ||
              !hostSess ||
              existingCore.getFrame() - bundle.admissionFrame < 12 ||
              existing.getRingSnapshot(bundle.admissionFrame) !== undefined
            ) {
              return {
                ok: false,
                reason: `Existing slot ${existingSlot} failed admitRemoteSlot without genuine ring eviction at frame ${bundle.admissionFrame}`,
                seed,
                scenario,
                finalFrame: tick,
                rollbacks: 0,
              };
            }
            for (let f = bundle.snapshotFrame; f <= existingCore.getFrame(); f += 1) {
              const hs = hostSess.getRingSnapshot(f);
              const es = existing.getRingSnapshot(f);
              if (hs && es && (hs.rdramHash !== es.rdramHash || hs.cpuHash !== es.cpuHash)) {
                return {
                  ok: false,
                  reason: `Existing slot ${existingSlot} diverged from host at frame ${f} before late-join re-anchor`,
                  seed,
                  scenario,
                  finalFrame: tick,
                  rollbacks: 0,
                };
              }
            }
            if (!existing.installAdmission(bundle) || !existing.admitRemoteSlot(targetSlot, bundle.admissionFrame)) {
              return {
                ok: false,
                reason: `Existing slot ${existingSlot} failed late-join re-anchor at frame ${bundle.admissionFrame}`,
                seed,
                scenario,
                finalFrame: tick,
                rollbacks: 0,
              };
            }
          }
        }
        cores[targetSlot] = core;
        sessions[targetSlot] = sess;
        activeSlots.push(targetSlot);
      }
    } else if (scenario === 'solo_to_2p' && tick === 100 && !admittedGuest) {
      admittedGuest = true;
      // ADR D13/D18: solo (delay=0) -> 2P starts a NEW attempt (attemptId=2, delay=2).
      const soloCore = cores[0]!;
      const soloSnap = soloCore.saveSnapshot();
      const newAttemptId = 2;
      const newDelay = 2;
      const mpBundle: AdmissionBundle = {
        attemptId: newAttemptId,
        coreBuildId: soloCore.coreBuildId,
        snapshotFrame: soloSnap.frame,
        admissionFrame: soloSnap.frame,
        delay: newDelay,
        activeSlots: [0, 1],
        snapshotBytes: soloSnap.bytes,
        appliedTagFrames: [[soloSnap.frame, soloSnap.frame]],
        inputTail: [],
      };
      sessions[0]?.destroy();
      const tr0 = net.createPeer(0);
      const tr1 = net.createPeer(1);
      const core0 = new DeterministicFakeCore();
      const core1 = new DeterministicFakeCore();
      const s0 = new RollbackSession(core0, tr0, {
        attemptId: newAttemptId,
        localSlot: 0,
        activeSlots: [0, 1],
        delay: newDelay,
        hashCadenceFrames: 60,
        mutantSkipTagSeed: opts.mutantSkipTagSeed ?? false,
        onDesyncNotice: () => {
          desyncTriggered = true;
        },
      });
      const s1 = new RollbackSession(core1, tr1, {
        attemptId: newAttemptId,
        localSlot: 1,
        activeSlots: [0, 1],
        delay: newDelay,
        hashCadenceFrames: 60,
        mutantSkipTagSeed: opts.mutantSkipTagSeed ?? false,
        onDesyncNotice: () => {
          desyncTriggered = true;
        },
      });
      if (!s0.installAdmission(mpBundle) || !s1.installAdmission(mpBundle)) {
        return {
          ok: false,
          reason: 'solo->2P new attempt admission failed',
          seed,
          scenario,
          finalFrame: tick,
          rollbacks: 0,
        };
      }
      if (s1.getAppliedTagFrame(mpBundle.snapshotFrame) === undefined) {
        return {
          ok: false,
          reason: 'Missing seeded applied_tag_frame on solo->2P transition',
          seed,
          scenario,
          finalFrame: tick,
          rollbacks: 0,
        };
      }
      // Seed neutral initial delay window for both slots on the new attempt
      for (let f = soloSnap.frame; f < soloSnap.frame + newDelay; f += 1) {
        s0.tracker.recordInput(0, f, NEUTRAL_INPUT);
        s0.tracker.recordInput(1, f, NEUTRAL_INPUT);
        s1.tracker.recordInput(0, f, NEUTRAL_INPUT);
        s1.tracker.recordInput(1, f, NEUTRAL_INPUT);
      }
      cores[0] = core0;
      cores[1] = core1;
      sessions[0] = s0;
      sessions[1] = s1;
      activeSlots = [0, 1];
    } else if (scenario === 'departed_slot_seal' && tick === 120 && departedSlot === null) {
      departedSlot = 2;
      net.disconnectPeer(2);
      // RoomDO computes sealFrame = max(reported highest contiguous) + 1 across ALL surviving peers.
      const survivors = activeSlots.filter((s) => s !== 2);
      let maxRep = -1;
      for (const s of survivors) {
        const rep = sessions[s]?.tracker.getHighestContiguous(2) ?? -1;
        if (rep > maxRep) maxRep = rep;
      }
      const computedSeal = maxRep + 1;
      const mutatedSeal = opts.mutantCorruptSealFrame ? Math.max(0, computedSeal - 2) : computedSeal;
      for (let i = 0; i < survivors.length; i += 1) {
        const s = survivors[i]!;
        sessions[s]?.applySealFrame(2, i === 0 ? mutatedSeal : computedSeal);
      }
      activeSlots = survivors;
    }

    let anyStepped = false;
    for (const slot of activeSlots) {
      const sess = sessions[slot];
      if (!sess) continue;
      if ((cores[slot]?.getFrame() ?? 0) >= totalFrames) continue;
      anyStepped = true;
      const prev = prevInputs[slot] ?? NEUTRAL_INPUT;
      const inp =
        opts.directedProfile === 'micro_nudge'
          ? {
              buttons: tick % 17 === 0 ? 1 : 0,
              lx:
                slot % 2 === 0
                  ? Math.max(-128, Math.min(127, prev.lx + (tick % 4 === 0 ? 1 : tick % 4 === 2 ? -1 : 0)))
                  : 0,
              ly:
                slot % 2 === 1
                  ? Math.max(-128, Math.min(127, prev.ly + (tick % 4 === 0 ? 1 : tick % 4 === 2 ? -1 : 0)))
                  : 0,
              cx: 0,
              cy: 0,
            }
          : sampleInput(rng, prev);
      prevInputs[slot] = inp;
      sess.tick(inp, simNowMs);
    }
    net.stepNetwork();
    if (tick > 160 && !anyStepped) break;
  }

  // Drain remaining in-flight packets with zero loss so all surviving peers settle to >= totalFrames
  net.setProfile({ baseLatencyFrames: 1, jitterFrames: 0, lossRate: 0 });
  for (let drain = 0; drain < 80; drain += 1) {
    simNowMs += simStepMs;
    net.stepNetwork();
    let maxFrame = 0;
    for (const slot of activeSlots) {
      const f = cores[slot]?.getFrame() ?? 0;
      if (f > maxFrame) maxFrame = f;
    }
    const targetFrame = Math.max(totalFrames, maxFrame);
    let anyBehind = false;
    for (const slot of activeSlots) {
      const sess = sessions[slot];
      const core = cores[slot];
      if (!sess || !core) continue;
      if (core.getFrame() < targetFrame) {
        anyBehind = true;
        sess.tick(NEUTRAL_INPUT, simNowMs);
      }
    }
    if (!anyBehind && !net.hasInFlight()) break;
  }
  // Finalize any last-tick pending rollback replays and in-flight gap-ask repairs on all surviving peers
  for (let settle = 0; settle < 12; settle += 1) {
    simNowMs += simStepMs;
    net.stepNetwork();
    for (const slot of activeSlots) {
      const sess = sessions[slot];
      if (sess) sess.tick(NEUTRAL_INPUT, simNowMs);
    }
  }
  // Catch up any peer that throttled during settle while awaiting a 1-RTT gap-ask reply
  for (let sync = 0; sync < 40; sync += 1) {
    simNowMs += simStepMs;
    net.stepNetwork();
    let maxFrame = 0;
    for (const slot of activeSlots) {
      const f = cores[slot]?.getFrame() ?? 0;
      if (f > maxFrame) maxFrame = f;
    }
    let allCaughtUp = true;
    for (const slot of activeSlots) {
      const sess = sessions[slot];
      const core = cores[slot];
      if (!sess || !core) continue;
      if (core.getFrame() < maxFrame) {
        allCaughtUp = false;
        sess.tick(NEUTRAL_INPUT, simNowMs);
      }
    }
    if (allCaughtUp) break;
  }

  // Compare hashes of all surviving peers at identical frame (>= totalFrames required!)
  if (desyncTriggered) {
    return {
      ok: false,
      reason: 'Confirmed-frame desync notice fired',
      seed,
      scenario,
      finalFrame: totalFrames,
      rollbacks: 0,
    };
  }

  const refSlot = activeSlots[0]!;
  const refCore = cores[refSlot]!;
  const refFrame = refCore.getFrame();
  const refHash = refCore.getConfirmedHashes();
  let totalRollbacks = 0;
  let maxRollbackDepth = 0;

  if (refFrame < totalFrames) {
    for (const slot of activeSlots) sessions[slot]?.destroy();
    return {
      ok: false,
      reason: `Survivor slot ${refSlot} stalled below totalFrames (${refFrame} < ${totalFrames})`,
      seed,
      scenario,
      finalFrame: refFrame,
      rollbacks: 0,
      maxRollbackDepth: 0,
    };
  }

  for (const slot of activeSlots) {
    const sess = sessions[slot];
    const core = cores[slot];
    if (!sess || !core) continue;
    totalRollbacks += sess.stats.rollbacks;
    if (sess.stats.maxRollbackDepth > maxRollbackDepth) maxRollbackDepth = sess.stats.maxRollbackDepth;
    if (core.getFrame() < totalFrames || core.getFrame() !== refFrame) {
      for (const s of activeSlots) sessions[s]?.destroy();
      return {
        ok: false,
        reason: `Survivor frame divergence: slot ${slot} at ${core.getFrame()} vs slot ${refSlot} at ${refFrame} (min ${totalFrames})`,
        seed,
        scenario,
        finalFrame: core.getFrame(),
        rollbacks: totalRollbacks,
        maxRollbackDepth,
      };
    }
    const h = core.getConfirmedHashes();
    if (h.rdramHash !== refHash.rdramHash || h.cpuHash !== refHash.cpuHash) {
      for (const s of activeSlots) sessions[s]?.destroy();
      return {
        ok: false,
        reason: `Final state hash mismatch slot ${slot} vs slot ${refSlot} at frame ${core.getFrame()}`,
        seed,
        scenario,
        finalFrame: core.getFrame(),
        rollbacks: totalRollbacks,
        maxRollbackDepth,
      };
    }
    sess.destroy();
  }

  return {
    ok: true,
    reason: null,
    seed,
    scenario,
    finalFrame: refFrame,
    rollbacks: totalRollbacks,
    maxRollbackDepth,
  };
}
