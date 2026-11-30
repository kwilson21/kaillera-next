import test from 'node:test';
import assert from 'node:assert/strict';
import { createArrivalDeadlineProbe } from './input-arrival-deadlines.mjs';

function warm(p) {
  for (let i = 0; i < 10; i++) p.arrival(i, i * 16);
  p.arm(35);
}

test('scores a stored forecast only at its future first use; later history can fill a hole', () => {
  const p = createArrivalDeadlineProbe();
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
  const p = createArrivalDeadlineProbe();
  warm(p);
  p.forward(7, 160);
  assert.equal(p.summary(), null);
  p.forward(9, 190);
  p.forward(10, 200);
  p.forward(11, 220);
  assert.equal(p.summary(), null);
  const q = createArrivalDeadlineProbe();
  warm(q);
  q.arrival(300, 1000);
  q.forward(10, 1000);
  assert.equal(q.summary(), null);
});
