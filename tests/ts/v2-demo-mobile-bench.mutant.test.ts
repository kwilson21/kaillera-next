import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildG3G9PhoneReport, type RawBenchSamples } from '../../web/demo/bench-metrics.ts';
import { runG3G9BenchOnWasm, type BenchWasmModule } from '../../web/demo/bench-worker.ts';

test('K4 mutant: ignoring 16.67ms frame budget or 1.5ms phone hash cap produces false PASS', () => {
  const failingPhone: RawBenchSamples = {
    romName: 'ssb64.z64',
    romBytes: 12 * 1024 * 1024,
    resFactor: 1,
    userAgent: 'BudgetPhone',
    deviceMemoryGiB: 3,
    hardwareConcurrency: 4,
    crossOriginIsolated: true,
    hasSharedArrayBuffer: true,
    forwardMs: [8.5, 9.2, 10.1, 11.0],
    headlessStepMs: [5.0, 5.5, 6.0, 6.4],
    singleTick7fMs: [38.0, 41.0, 44.0, 47.0],
    amortized2fMs: [14.0, 15.1, 16.0, 16.4],
    amortized3fMs: [19.0, 21.0, 22.0, 23.5],
    hash15Ms: [1.9, 2.2, 2.5, 2.8],
    hash30Ms: [1.9, 2.2, 2.5, 2.8],
    hash60Ms: [1.9, 2.2, 2.5, 2.8],
    elapsedMs: 500,
  };

  const clean = buildG3G9PhoneReport(failingPhone, '2026-12-31T00:00:00.000Z');
  assert.equal(clean.g3.singleTickFitsBudget, false);
  assert.equal(clean.g3.recommendedReplayModel, 'amortized');
  assert.equal(clean.g9.cadences[30].passesPhoneThreshold, false);

  const mutant = buildG3G9PhoneReport(failingPhone, '2026-12-31T00:00:00.000Z', {
    mutantIgnoreBudgetForSingleTick: true,
    mutantAllowSlowHash: true,
  });
  assert.equal(mutant.g3.singleTickFitsBudget, true);
  assert.equal(mutant.g3.recommendedReplayModel, 'single-tick');
  assert.equal(mutant.g9.cadences[30].passesPhoneThreshold, true);
});

test('K4 mutant: skipping rollback delta check masks a broken core that never rolls back', async () => {
  const brokenCore: BenchWasmModule = {
    HEAPU8: new Uint8Array(1024 * 1024),
    _malloc: () => 64,
    _free: () => undefined,
    _kn_host_bootstrap_init: () => 0,
    _kn_host_load_rom: () => 0,
    _kn_host_step_frame: () => 0,
    _kn_host_rb_init: () => 0,
    _kn_host_rb_feed: () => 0,
    _kn_host_rb_step: () => 1,
    _kn_host_rb_get_rollbacks: () => 0,
    _kn_host_rb_get_replay_frames: () => 0,
    _kn_host_rb_sample_confirmed_hash: () => 1,
    _kn_host_rb_destroy: () => undefined,
    _kn_host_deinit: () => undefined,
  };
  const env = {
    romName: 'ssb64.z64',
    userAgent: 'Test',
    deviceMemoryGiB: null,
    hardwareConcurrency: null,
    crossOriginIsolated: true,
    hasSharedArrayBuffer: true,
  };
  const cfg = {
    warmupFrames: 1,
    forwardFrames: 16,
    headlessFrames: 1,
    rollbackBursts: 1,
    amortizedBursts: 1,
    paceMs: 0,
  };

  await assert.rejects(
    () => runG3G9BenchOnWasm(brokenCore, new Uint8Array([1, 2, 3, 4]), env, cfg),
    /Expected depth-7/,
  );
  const masked = await runG3G9BenchOnWasm(brokenCore, new Uint8Array([1, 2, 3, 4]), env, {
    ...cfg,
    mutantSkipRollbackCheck: true,
  });
  assert.equal(masked.singleTick7fMs.length, 1);
});
