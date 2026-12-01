import test from 'node:test';
import { wrapNativeExport } from './native-export-probe.mjs';
import assert from 'node:assert/strict';
import { createArrivalDeadlineProbe } from './input-arrival-deadlines.mjs';

function warm(p) {
  for (let i = 0; i < 10; i++) p.arrival(i, i * 16);
  p.arm(35, 4);
}

test('scores a stored forecast only at its future first use; later history can fill a hole', () => {
  const p = createArrivalDeadlineProbe(1);
  warm(p);
  p.arrival(14, 160);
  p.forward(9, 161);
  p.forward(10, 177);
  p.forward(11, 193);
  p.arrival(12, 197);
  p.forward(12, 209);
  p.forward(13, 225);
  const q = p.summary();
  assert.equal(q.scored, 2);
  assert.equal(q.knownHoles, 2);
  assert.equal(q.late, 1);
  assert.equal(q.rttFitsLateHoles, 1);
  assert.equal(q.nominalErrors, 1);
});

test('excludes warmup, discontinuous use and overwritten receipt windows', () => {
  const p = createArrivalDeadlineProbe(1);
  warm(p);
  p.forward(7, 160);
  assert.equal(p.summary(), null);
  assert.equal(p.incompleteReason().reason, 'no scored first use');
  p.forward(9, 190);
  p.forward(10, 200);
  p.forward(11, 220);
  assert.equal(p.summary(), null);
  assert.deepEqual(p.incompleteReason(), { reason: 'forward discontinuity', previous: 7, key: 9, newestReceipt: 9 });
  const q = createArrivalDeadlineProbe(1);
  warm(q);
  q.arrival(300, 1000);
  q.forward(10, 1000);
  assert.equal(q.summary(), null);
  assert.deepEqual(q.incompleteReason(), {
    reason: 'receipt history overwritten',
    previous: null,
    key: 10,
    newestReceipt: 300,
  });
  q.arm(35, 4);
  assert.equal(q.incompleteReason().reason, 'no scored first use');
});

test('compares one and two earlier first uses for the exact same scored inputs', () => {
  const p = createArrivalDeadlineProbe(1);
  warm(p);
  p.forward(10, 160);
  p.forward(11, 176);
  p.arrival(13, 185);
  p.forward(12, 192);
  p.forward(13, 208);
  p.arrival(14, 220);
  p.forward(14, 224);
  p.forward(15, 240);
  const result = p.summary();
  assert.equal(result.version, 2);
  assert.equal(result.scored, 3);
  assert.equal(result.late, 1);
  assert.deepEqual(result.earlierUse, [
    { framesEarlier: 1, newlyLate: 1, late: 2 },
    { framesEarlier: 2, newlyLate: 2, late: 3 },
  ]);
  p.arm(35, 2);
  for (let key = 16; key < 20; key++) {
    p.arrival(key, key * 16 - 1);
    p.forward(key, key * 16);
  }
  assert.deepEqual(p.summary().earlierUse, [{ framesEarlier: 1, newlyLate: 1, late: 1 }]);
});

test('persistence uses only outcomes already scored and never predicts a received tag late', () => {
  const p = createArrivalDeadlineProbe(1);
  warm(p);
  for (let key = 10; key <= 16; key++) {
    // At use 14 the previous scored input was late, but target 17 is already present.
    if (key === 14) p.arrival(17, 379);
    p.forward(key, key * 20 + 100);
  }
  const prior = p.summary();
  assert.equal(prior.scored, 4);
  assert.equal(prior.late, 4);
  assert.equal(prior.persistenceErrors, 3); // The first three forecasts had no scored history.
  p.forward(17, 440);
  assert.equal(p.summary().persistenceFalseLate, 0);
  p.forward(18, 460);
  assert.equal(p.summary().late, 5);

  p.arm(35, 4);
  for (let key = 19; key <= 22; key++) p.forward(key, key * 20 + 100);
  assert.equal(p.summary().persistenceErrors, 1);
  assert.equal(p.summary().nominalErrors, 1);
});

test('counts a native correction only on the first receipt of a scored late input', () => {
  const p = createArrivalDeadlineProbe(1);
  warm(p);
  for (let key = 10; key <= 16; key++) p.forward(key, key * 20 + 100);
  p.arrival(16, 421, 1); // Forecast late after use 13 was scored.
  p.arrival(16, 422, 1);
  p.arrival(13, 423, 0); // Arrived after use but the core needed no rewind.
  p.arrival(15, 424); // Synthetic delivery has no native disposition.
  p.arrival(15, 425, 1);
  let q = p.summary();
  assert.deepEqual([q.late, q.nativeLateReceipts, q.nativeLateCorrections, q.forecastLateCorrections], [4, 2, 1, 1]);
  p.arm(35, 4);
  p.arrival(14, 426, 1); // Earlier window.
  for (let key = 17; key <= 20; key++) p.forward(key, key * 20 + 100);
  q = p.summary();
  assert.equal(q.nativeLateReceipts, 0);
});

test('the first lazy native admission keeps both observers on later real receipts', () => {
  const core = {
    feed(tag) {
      this.feed = (next) => next % 2;
      return this.feed(tag);
    },
  };
  const seen = [[], []];
  for (const observer of seen) {
    wrapNativeExport(core, 'feed', (call, [tag]) => {
      const result = call(tag);
      observer.push([tag, result]);
      return result;
    });
  }
  assert.deepEqual([core.feed(14), core.feed(15), core.feed(16)], [0, 1, 0]);
  assert.deepEqual(seen[0], [
    [14, 0],
    [15, 1],
    [16, 0],
  ]);
  assert.deepEqual(seen[0], seen[1]);
});
