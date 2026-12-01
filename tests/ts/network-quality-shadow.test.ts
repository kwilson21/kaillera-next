import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createNetworkQualityShadow } from '../../web/src/play/network-quality-shadow.ts';
import { classifyNetworkQuality } from '../../web/src/play/network-quality.ts';
import { createFastFrameWindow, type ArrivalChannel } from '../../web/src/play/network-arrivals.ts';

test('the pacing rule checks whether fast input covered a long ordered-channel gap', () => {
  const observation = {
    timingCoverage: true,
    durationMs: 10_000,
    normalStepP95Ms: 4,
    forwardFps: 60,
    rtt: { samples: 20, p50Ms: 27, p95Ms: 32 },
    arrivalGaps: {
      lockstep: { samples: 150, p95Ms: 20, maxMs: 5625 },
      'rollback-input': { samples: 600, p95Ms: 23 },
    },
    fastFrameGaps: { observedFrames: 598, missingFrames: 2, longestGapFrames: 1, maxAdvanceGapMs: 32 },
  };
  assert.equal(classifyNetworkQuality(observation, 'deadline', 48), 'Unstable');
  assert.equal(classifyNetworkQuality(observation, 'pacing', 48), 'Excellent');
  for (const control of [
    { forwardFps: 30 },
    { normalStepP95Ms: 20 },
    { fastFrameGaps: null },
    { fastFrameGaps: { ...observation.fastFrameGaps, observedFrames: 200 } },
    { fastFrameGaps: { ...observation.fastFrameGaps, missingFrames: 8, longestGapFrames: 8 } },
    { fastFrameGaps: { observedFrames: 540, missingFrames: 0, longestGapFrames: 0, maxAdvanceGapMs: 1000 } },
    { fastFrameGaps: { observedFrames: 540, missingFrames: 0, longestGapFrames: 0 } },
  ]) {
    assert.equal(classifyNetworkQuality({ ...observation, ...control }, 'pacing', 48), 'Unstable');
  }
});

test('fast input silence includes window boundaries and ignores duplicate or older frames', () => {
  const channel: ArrivalChannel = Object.assign(new EventTarget(), { label: 'rollback-input' });
  const sample = createFastFrameWindow(0);
  const record = (frame: number, at: number) => sample.record(channel, new Int32Array([frame, 0]).buffer, at);
  record(10, 200);
  record(11, 216);
  assert.deepEqual(sample.summarize(channel, 250), {
    observedFrames: 2,
    missingFrames: 0,
    longestGapFrames: 0,
    maxAdvanceGapMs: 200,
  });
  record(11, 600);
  record(9, 900);
  assert.equal(sample.summarize(channel, 1000)?.maxAdvanceGapMs, 784);
  record(12, 1200);
  assert.equal(sample.summarize(channel, 1300)?.maxAdvanceGapMs, 984);
});

function simulation() {
  class Channel extends EventTarget {
    readonly label: string;
    readonly signals: AbortSignal[] = [];
    constructor(label: string) {
      super();
      this.label = label;
    }
    override addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (typeof options === 'object' && options.signal) this.signals.push(options.signal);
      super.addEventListener(type, listener, options);
    }
  }
  const ordered = new Channel('lockstep');
  const fast = new Channel('rollback-input');
  let time = 0;
  let epoch = 0;
  let frame = 0;
  let step = 3;
  let scheduled: (() => void) | undefined;
  const ticks: { at: number; path: string; step: number }[] = [];
  const shadow = createNetworkQualityShadow({
    source: () => ({
      ordered,
      fast,
      epoch,
      resyncs: 0,
      request: 0,
      failedRollbacks: 0,
      frame,
      rtt: Array(20).fill(27),
    }),
    now: () => time,
    profile: () => ticks,
    repeat: (poll) => {
      scheduled = poll;
      return () => {
        scheduled = undefined;
      };
    },
  });
  const feed = (bad = false) => {
    const start = time;
    ticks.push({ at: start, path: 'normal', step });
    for (let offset = 16, tag = 0; offset < 10_000; offset += 16, tag++) {
      time = start + offset;
      ticks.push({ at: time, path: 'normal', step });
      if (bad && offset > 2_000 && offset < 3_500) continue;
      const data = new Int32Array([tag, 0]).buffer;
      ordered.dispatchEvent(new MessageEvent('message', { data }));
      if (!bad) fast.dispatchEvent(new MessageEvent('message', { data }));
    }
    time = start + 10_000;
    frame += bad ? 200 : 600;
    scheduled?.();
  };
  return {
    shadow,
    feed,
    recheck: () => scheduled?.(),
    advance: (ms: number) => (time += ms),
    recover: () => epoch++,
    throttle: () => (step = 28),
    ordered,
    fast,
    polling: () => !!scheduled,
  };
}

test('the disabled shadow attaches nothing and opt-out immediately drops the grade and listeners', () => {
  const { shadow, feed, ordered, fast, polling } = simulation();
  assert.equal(shadow.read(), null);
  assert.equal(polling(), false);
  assert.equal(ordered.signals.length + fast.signals.length, 0);
  shadow.setEnabled(true);
  feed();
  assert.deepEqual(shadow.read(), { grade: 'Excellent', version: 1 });
  shadow.setEnabled(false);
  assert.equal(shadow.read(), null);
  assert.equal(polling(), false);
  assert.ok([...ordered.signals, ...fast.signals].every((signal) => signal.aborted));
});

test('two distinct complete windows change an ordinary grade and CPU uncertainty clears it', () => {
  const { shadow, feed, recheck, throttle } = simulation();
  shadow.setEnabled(true);
  feed();
  feed(true);
  recheck();
  assert.equal(shadow.read()?.grade, 'Excellent');
  feed(true);
  assert.equal(shadow.read()?.grade, 'Poor');
  throttle();
  feed();
  assert.equal(shadow.read(), null);
});

test('elapsed time, epoch changes and closed channels discard the report and require a fresh window', () => {
  const { shadow, feed, advance, recheck, recover, fast } = simulation();
  shadow.setEnabled(true);
  feed();
  advance(12_001);
  assert.equal(shadow.read(), null);
  recheck();
  feed();
  assert.equal(shadow.read()?.grade, 'Excellent');
  recover();
  assert.equal(shadow.read(), null);
  recheck();
  feed();
  assert.equal(shadow.read()?.grade, 'Excellent');
  fast.dispatchEvent(new Event('close'));
  assert.equal(shadow.read(), null);
});

test('a hold entirely between polls clears the previous grade, pending grade and listeners', () => {
  const { shadow, feed, recheck, ordered, fast } = simulation();
  shadow.setEnabled(true);
  feed();
  feed(true);
  assert.equal(shadow.read()?.grade, 'Excellent');
  assert.equal(shadow.observing, true);

  shadow.clear();
  assert.equal(shadow.observing, false);
  assert.ok([...ordered.signals, ...fast.signals].every((signal) => signal.aborted));
  recheck();
  assert.equal(shadow.read(), null);
  feed(true);
  assert.equal(shadow.read()?.grade, 'Poor');
});

test('the browser source requires a running Smash battle and two usable transports', () => {
  const engine = readFileSync(new URL('../../web/static/netplay-rollback.js', import.meta.url), 'utf8');
  const start = engine.indexOf('  const _networkQualityWindowUsable =');
  const end = engine.indexOf('  const tick =', start);
  assert.ok(start >= 0 && end > start);
  let verified = true;
  let inBattle = true;
  const channel = { readyState: 'open' };
  const peer = { slot: 1, dc: channel, rbDc: channel, rbDcUnreliable: true };
  const context = {
    PHASE_RUNNING: 1,
    _phase: 1,
    _useCRollback: true,
    _predictionsPaused: false,
    _externalTickPaused: false,
    _isSpectator: false,
    _rbTransport: 'dual',
    _rbInitFrame: 0,
    _frameNum: 60,
    BOOT_GRACE_FRAMES: 10,
    document: { hidden: false },
    window: { EJS_emulator: { gameManager: { Module: { _kn_get_failed_rollbacks: () => 0 } } } },
    _coreFatalError: false,
    _config: { gameId: 'ssb64' },
    NetplayRollbackApi: { isInMatch: () => inBattle },
    _lastUsersUpdated: null,
    _lateJoinHoldsFrame: () => false,
    _joinHold: false,
    _checkpoint: null,
    _cutRerun: false,
    _ownerRepair: false,
    _pendingResyncState: null,
    _resyncRequestInFlight: false,
    _owedResync: false,
    _lifecycleResyncPending: false,
    _syncTargetFrame: -1,
    _catchUpTo: -1,
    _hostMatchUnverified: () => !verified,
    _activeRoster: new Set([0, 1]),
    _peerPhantom: {},
    getInputPeers: () => [peer],
    _syncQueueEpoch: 1,
    _resyncCount: 0,
    _resyncRequestId: 0,
  };
  const read = () => runInNewContext(engine.slice(start, end) + '\n_networkQualitySource()', { ...context });
  assert.notEqual(read(), null);
  inBattle = false;
  assert.equal(read(), null);
  inBattle = true;
  context._config.gameId = 'unknown';
  assert.equal(read(), null);
  context._config.gameId = 'smash-remix';
  peer.rbDcUnreliable = false;
  assert.equal(read(), null);
  peer.rbDcUnreliable = true;
  context._externalTickPaused = true;
  assert.equal(read(), null);
  context._externalTickPaused = false;
  assert.notEqual(read(), null);
  verified = false;
  assert.equal(read(), null);
});
