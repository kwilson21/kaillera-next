import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createInputTrainingCapture, type TrainingCaptureRequest } from '../../web/src/play/training-capture.ts';

const both = (1 << 1) | (1 << 2);
const neutral = () => ({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });

const fixture = (timingSlots = [1, 2]) => {
  const sent: Array<{ event: string; payload: TrainingCaptureRequest }> = [];
  let sequence = 0;
  let authorized = true;
  let now = 0;
  const capture = createInputTrainingCapture({
    socket: {
      connected: true,
      timeout: () => ({
        volatile: {
          async emitWithAck(event, payload) {
            sent.push({ event, payload });
            if (event === 'training-segment') return { segment: String(++sequence), timingSlots };
            if (event === 'training-cut') return true;
            return { status: 'saved' };
          },
        },
      }),
    },
    matchId: 'game1',
    build: () => 'core1',
    engine: () => ({ maxFrames: 22, trueRollback: true }),
    epoch: () => 'a'.repeat(32),
    authorization: () => (authorized ? { receipt: '0'.repeat(64), revision: 1 } : undefined),
    now: () => now,
    checkHistory: 48,
  });
  const observe = (frame: number, mask = both) => capture.observe(0, mask, frame, 3);
  const compare = (frame: number, slot: number, nextFrame: number, matches = true) => {
    capture.compare(
      {
        kind: matches ? 'match' : 'mismatch',
        frame,
        slot,
        local: { gp: 1, game: 0 },
        peer: { gp: matches ? 1 : 2, game: 0 },
      },
      nextFrame,
    );
  };
  const verify = (frame: number, nextFrame: number) => {
    capture.file(frame);
    compare(frame, 1, nextFrame);
    compare(frame, 2, nextFrame);
  };
  const advance = (from: number, through: number) => {
    for (let f = from; f <= through; f++) {
      capture.feed(1, f - 3);
      capture.advance(f, f - 3, capture.authored({ ...neutral(), buttons: f }), -1, () => f);
    }
  };
  const chunks = (event: string) => sent.flatMap((entry) => (entry.event === event ? [entry.payload] : []));
  return {
    capture,
    observe,
    compare,
    verify,
    advance,
    chunks,
    owners: () => chunks('training-owner-chunk').flatMap((entry) => ('frames' in entry ? [entry] : [])),
    timing: () => chunks('training-timing-chunk').flatMap((entry) => ('events' in entry ? [entry] : [])),
    revoke: () => (authorized = false),
    later: () => (now += 21_000),
  };
};

test('every required peer confirms the same saved state before authored input and timing can upload', async () => {
  const run = fixture();
  run.observe(10);
  run.verify(14, 30);
  await setImmediate();
  run.capture.feed(2, 25);
  run.capture.replay(28, 4);
  run.capture.hold(15);
  run.advance(30, 55);
  run.capture.file(44);
  run.capture.file(50);
  run.compare(50, 1, 56);
  run.compare(50, 2, 56);
  run.compare(44, 1, 56);
  await setImmediate();
  assert.equal(run.chunks('training-owner-chunk').length, 0);
  run.compare(44, 2, 56);
  await setImmediate();
  assert.deepEqual(
    run.owners().map(({ firstTag, lastTag }) => [firstTag, lastTag]),
    [
      [30, 40],
      [41, 46],
    ],
  );
  const traces = run.timing();
  assert.deepEqual(
    traces.map(({ firstTag, lastTag }) => [firstTag, lastTag]),
    [
      [30, 40],
      [41, 46],
    ],
  );
  assert.deepEqual(traces[0]?.engine, { maxFrames: 22, trueRollback: true });
  assert.deepEqual(traces[0]?.events.slice(0, 5), [
    { kind: 'feed', frame: 30, slot: 2, tag: 25 },
    { kind: 'replay', frame: 30, slot: null, tag: 28, frameAdv: 4 },
    { kind: 'hold', frame: 30, slot: null, tag: -1, frameAdv: 15 },
    { kind: 'feed', frame: 30, slot: 1, tag: 27 },
    { kind: 'advance', frame: 30, slot: null, tag: 27, frameAdv: -1, rollbacks: 30 },
  ]);
});

test('recovery, synthetic input and divergence split capture and prevent the uncertain tail from uploading', async () => {
  const run = fixture();
  run.observe(10);
  run.verify(14, 30);
  await setImmediate();
  run.advance(30, 38);
  run.capture.advance(39, 36, neutral(), -1, () => 39);
  run.verify(50, 51);
  await setImmediate();
  assert.equal(run.chunks('training-owner-chunk').length, 0);
  run.observe(52, 0);
  run.observe(80);
  run.verify(84, 100);
  await setImmediate();
  run.advance(100, 125);
  run.verify(111, 126);
  run.capture.file(119);
  run.compare(119, 1, 126, false);
  await setImmediate();
  assert.deepEqual(
    run.owners().map(({ segment, firstTag, lastTag }) => [segment, firstTag, lastTag]),
    [['2', 100, 107]],
  );
  run.capture.rewind(108);
  await setImmediate();
  assert.deepEqual(run.chunks('training-cut'), [{ segment: '2', trustedThrough: -1 }]);
});

test('partial timing grants collect only owner inputs, and withdrawing discards the next chunk', async () => {
  const run = fixture([1]);
  run.observe(10);
  run.verify(14, 30);
  await setImmediate();
  run.advance(30, 55);
  run.verify(50, 56);
  await setImmediate();
  assert.equal(run.chunks('training-owner-chunk').length, 1);
  assert.equal(run.chunks('training-timing-chunk').length, 0);
  run.revoke();
  run.observe(56);
  run.later();
  run.verify(60, 62);
  await setImmediate();
  assert.equal(run.chunks('training-owner-chunk').length, 1);
  assert.equal(run.chunks('training-segment').length, 1);
});
