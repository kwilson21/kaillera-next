import assert from 'node:assert/strict';
import test from 'node:test';
import { NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import { RollbackSession } from '../../web/netcode/rollback-session.ts';
import { DeterministicFakeCore, runDstMatch, type DstScenario } from './dst-harness.ts';

const ALL_SCENARIOS: readonly DstScenario[] = [
  'packet_loss',
  'jitter',
  'disconnect_reconnect',
  'late_join',
  'dual_path_switch',
  'solo_to_2p',
  'departed_slot_seal',
];

test('contract-directed boundary probes pass across all 7 scenarios and stress profiles', () => {
  let passed = 0;

  for (const scenario of ALL_SCENARIOS) {
    for (let i = 0; i < 6; i += 1) {
      const profile = i < 3 ? 'micro_nudge' : 'burst_jitter';
      const res = runDstMatch(90_000 + passed, scenario, { frames: 300, directedProfile: profile });
      assert.equal(res.ok, true, `Directed ${profile} ${scenario} seed ${res.seed} failed: ${res.reason}`);
      passed += 1;
    }
  }

  assert.equal(passed, 42);
});

function runMicroNudgeProbe(inputEquals?: (a: N64Input, b: N64Input) => boolean) {
  const net = new LocalFakeNetwork(42, { baseLatencyFrames: 2, jitterFrames: 2, lossRate: 0.04 });
  const cores = [new DeterministicFakeCore(), new DeterministicFakeCore()];
  const trs = [net.createPeer(0), net.createPeer(1)];
  const sessions = [0, 1].map(
    (slot) =>
      new RollbackSession(cores[slot]!, trs[slot]!, {
        attemptId: 1,
        localSlot: slot,
        activeSlots: [0, 1],
        delay: 2,
        hashCadenceFrames: 60,
        ...(inputEquals ? { mutantInputEquals: inputEquals } : {}),
      }),
  );

  let prev0: N64Input = NEUTRAL_INPUT;
  let prev1: N64Input = NEUTRAL_INPUT;
  let simNowMs = 0;
  for (let tick = 0; tick < 180; tick += 1) {
    simNowMs += 1000 / 60;
    const nudge = tick % 4 === 0 ? 1 : tick % 4 === 2 ? -1 : 0;
    prev0 = { buttons: 0, lx: Math.max(-128, Math.min(127, prev0.lx + nudge)), ly: 0, cx: 0, cy: 0 };
    prev1 = { buttons: 0, lx: 0, ly: Math.max(-128, Math.min(127, prev1.ly + nudge)), cx: 0, cy: 0 };
    if (cores[0]!.getFrame() < 150) sessions[0]!.tick(prev0, simNowMs);
    if (cores[1]!.getFrame() < 150) sessions[1]!.tick(prev1, simNowMs);
    net.stepNetwork();
  }

  net.setProfile({ baseLatencyFrames: 1, jitterFrames: 0, lossRate: 0 });
  for (let d = 0; d < 80; d += 1) {
    simNowMs += 1000 / 60;
    net.stepNetwork();
    const maxF = Math.max(150, cores[0]!.getFrame(), cores[1]!.getFrame());
    for (let i = 0; i < 2; i += 1) {
      if (cores[i]!.getFrame() < maxF) sessions[i]!.tick(NEUTRAL_INPUT, simNowMs);
    }
  }
  for (let s = 0; s < 12; s += 1) {
    simNowMs += 1000 / 60;
    net.stepNetwork();
    sessions[0]!.tick(NEUTRAL_INPUT, simNowMs);
    sessions[1]!.tick(NEUTRAL_INPUT, simNowMs);
  }
  for (let sync = 0; sync < 40; sync += 1) {
    simNowMs += 1000 / 60;
    net.stepNetwork();
    const maxF = Math.max(150, cores[0]!.getFrame(), cores[1]!.getFrame());
    let caughtUp = true;
    for (let i = 0; i < 2; i += 1) {
      if (cores[i]!.getFrame() < maxF) {
        caughtUp = false;
        sessions[i]!.tick(NEUTRAL_INPUT, simNowMs);
      }
    }
    if (caughtUp) break;
  }

  const f0 = cores[0]!.getFrame();
  const f1 = cores[1]!.getFrame();
  const h0 = cores[0]!.getConfirmedHashes();
  const h1 = cores[1]!.getConfirmedHashes();
  sessions[0]!.destroy();
  sessions[1]!.destroy();
  assert.ok(f0 >= 150 && f0 === f1, `Expected peers to align at >= 150 frames (got ${f0} vs ${f1})`);
  return { h0, h1 };
}

test('K4 mutant: micro-nudge directed probe catches 1-unit stick tolerance leak on trial 1', () => {
  const faultyEq = (a: N64Input, b: N64Input): boolean =>
    a.buttons === b.buttons &&
    Math.abs(a.lx - b.lx) <= 1 &&
    Math.abs(a.ly - b.ly) <= 1 &&
    Math.abs(a.cx - b.cx) <= 1 &&
    Math.abs(a.cy - b.cy) <= 1;

  const control = runMicroNudgeProbe();
  assert.equal(control.h0.rdramHash, control.h1.rdramHash, 'Strict input matching must converge on micro-nudge probe');
  assert.equal(control.h0.cpuHash, control.h1.cpuHash, 'Strict input matching must converge on micro-nudge probe');

  const mutant = runMicroNudgeProbe(faultyEq);
  assert.ok(
    mutant.h0.rdramHash !== mutant.h1.rdramHash || mutant.h0.cpuHash !== mutant.h1.cpuHash,
    'Expected 1-unit stick tolerance leak to diverge hashes under micro-nudge probe',
  );
});
