import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import {
  computeAutoDelayFrames,
  DEFAULT_AUTO_DELAY_FRAMES,
  formatEffectiveDelayText,
  RB_ROLLBACK_BUDGET_FRAMES,
} from '../../web/play/auto-delay.ts';
import {
  fetchNeuralWeightsB64,
  loadNeuralPredictionEnabled,
  NEURAL_PREDICTION_STORAGE_KEY,
  parseNeuralModelJson,
  saveNeuralPredictionEnabled,
} from '../../web/play/neural-weights.ts';
import { CfRealtimeAdapter } from '../../web/transport/cf-realtime-adapter.ts';
import { DeferredSfuTransport } from '../../web/transport/deferred-sfu-transport.ts';
import { LiveKitAdapter } from '../../web/transport/livekit-adapter.ts';

function makeRoomView(connectedSlots: readonly number[]): RoomView {
  const connected = new Set(connectedSlots);
  return {
    roomId: 'RMAD01',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: 0,
    delay: 2,
    gameId: null,
    romSha256: null,
    sessionSaveHash: null,
    seats: [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: connected.has(slot) ? `p${slot}` : null,
      name: connected.has(slot) ? `P${slot}` : null,
      seatGeneration: connected.has(slot) ? 1 : 0,
      connected: connected.has(slot),
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: true,
      sealedAtFrame: null,
    })),
    spectatorCount: 0,
    state: 'lobby',
  };
}

test('computeAutoDelayFrames returns 0 for solo, 1f fallback when unmeasured, and RTT-scaled frames when measured', () => {
  assert.equal(DEFAULT_AUTO_DELAY_FRAMES, 1);
  assert.equal(computeAutoDelayFrames(null, 0), 0);
  assert.equal(
    computeAutoDelayFrames(makeRoomView([0]), 0, () => 80),
    0,
  );
  assert.equal(
    computeAutoDelayFrames(makeRoomView([0, 1]), 0, () => null),
    DEFAULT_AUTO_DELAY_FRAMES,
  );
  assert.equal(RB_ROLLBACK_BUDGET_FRAMES, 4);
  assert.equal(
    computeAutoDelayFrames(makeRoomView([0, 1, 2]), 0, (s) => (s === 1 ? 30 : 134)),
    1,
  );
  assert.equal(
    computeAutoDelayFrames(makeRoomView([0, 1]), 0, () => 200),
    2,
  );
  assert.equal(
    computeAutoDelayFrames({ ...makeRoomView([0, 1, 2]), mode: 'lockstep' }, 0, (s) => (s === 1 ? 30 : 134)),
    4,
  );
  assert.equal(
    computeAutoDelayFrames(makeRoomView([0, 1]), 0, () => 999),
    12,
  );
  assert.equal(formatEffectiveDelayText(true, 4, 2, 'rollback'), 'Auto (4)');
  assert.equal(formatEffectiveDelayText(false, 4, 3, 'rollback'), 'Fixed (3)');
  assert.equal(formatEffectiveDelayText(true, 4, 2, 'streaming'), '');
});

test('SFU adapters expose null measured RTT until real RTT is recorded', () => {
  const cf = new CfRealtimeAdapter({ localSlot: 0 });
  assert.equal(cf.getRttMs(1), 40);
  assert.equal(cf.getMeasuredRttMs(1), null);
  cf.updateRttMs(1, 134);
  assert.equal(cf.getMeasuredRttMs(1), 134);

  const lk = new LiveKitAdapter({ localSlot: 0 });
  assert.equal(lk.getMeasuredRttMs(1), null);
  lk.updateRttMs(1, 66);
  assert.equal(lk.getMeasuredRttMs(1), 66);

  const deferred = new DeferredSfuTransport();
  assert.equal(deferred.getMeasuredRttMs(1), null);
});

test('neural-weights parses committed static model JSON, persists toggle safely, and handles fetch failures', async () => {
  const staticB64 = parseNeuralModelJson(readFileSync(resolve('web/static/neural_predictor_model.json'), 'utf8'));
  assert.ok(staticB64);
  assert.equal(parseNeuralModelJson('{"weights_count":1,"model_b64":"abc"}'), null);
  assert.equal(parseNeuralModelJson('not-json'), null);

  const mem = new Map<string, string>();
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  assert.equal(loadNeuralPredictionEnabled(store), true);
  assert.equal(saveNeuralPredictionEnabled(false, store), true);
  assert.equal(mem.get(NEURAL_PREDICTION_STORAGE_KEY), '0');
  assert.equal(loadNeuralPredictionEnabled(store), false);
  assert.equal(
    loadNeuralPredictionEnabled({
      getItem: () => {
        throw new Error('blocked');
      },
    }),
    true,
  );
  assert.equal(await fetchNeuralWeightsB64(async () => new Response('not-found', { status: 404 })), null);

  let observedSignal: AbortSignal | undefined;
  let aborted = false;
  const stalledResult = await fetchNeuralWeightsB64(async (_url, init) => {
    observedSignal = init?.signal ?? undefined;
    observedSignal?.addEventListener('abort', () => {
      aborted = true;
    });
    return new Promise<Response>(() => {});
  }, 15);
  assert.equal(stalledResult, null);
  assert.equal(aborted, true);
  assert.equal(observedSignal?.aborted, true);
});
