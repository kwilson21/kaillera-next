import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyResyncSidecars } from './resync-sidecar-evidence.mjs';

const state = (frame) => ({ frame, fp: 18, words: Array(18).fill(0), hle: 'abcd', hleBytes: 9120 });
const ready = (source) => `resync ready (full, 824KB wire, source=${source}, answerFor=1)`;
const applied = (id, frame) => `sync #${id} applied (frame ${frame} -> ${frame}, next in 120f)`;

test('requires two complete socket applies, including a later apply at the same frame', () => {
  const host = [state(40), state(40)];
  const guest = [
    { ...state(40), resync: 3 },
    { ...state(40), resync: 4 },
  ];
  const lines = [ready('socket'), applied(3, 40), ready('socket'), applied(4, 40)];
  const run = verifyResyncSidecars(host, guest, lines, 'socket', 2);
  assert.equal(run.passed, true);
  assert.deepEqual(run.verified, [
    { resync: 3, frame: 40 },
    { resync: 4, frame: 40 },
  ]);
  assert.equal(verifyResyncSidecars(host, guest, lines.slice(0, 2), 'socket', 2).passed, false);
  const repeated = [ready('socket'), applied(3, 40), ready('socket'), applied(3, 40)];
  assert.equal(verifyResyncSidecars(host, guest, repeated, 'socket', 2).failures[0].reason, 'repeated apply');
});

test('fails closed when a later apply lacks an exclusive stage or probe', () => {
  const host = [state(40)];
  const guest = [{ ...state(40), resync: 3 }];
  const lines = [ready('socket'), applied(3, 40), ready('socket'), applied(4, 40)];
  assert.equal(verifyResyncSidecars(host, guest, lines, 'socket', 2).failures[0].reason, 'unpaired apply');
  const ambiguous = [ready('dc'), ...lines];
  assert.equal(verifyResyncSidecars(host, guest, ambiguous, 'socket', 2).failures[0].reason, 'unproven transport');
  const fallback = [ready('dc'), applied(3, 40)];
  assert.equal(verifyResyncSidecars(host, guest, fallback, 'socket', 1).passed, false);
});

test('rejects missing sidecars, conflicting same-frame reads and different HLE bytes', () => {
  const read = state(40);
  const apply = { ...read, resync: 2 };
  const lines = [ready('dc'), applied(2, 40)];
  const partial = { ...read, fp: null, words: null, hle: null, hleBytes: 0 };
  assert.equal(
    verifyResyncSidecars([partial], [{ ...partial, resync: 2 }], lines, 'dc', 1).failures[0].reason,
    'incomplete sidecars',
  );
  assert.equal(
    verifyResyncSidecars([read, { ...read, fp: 2 }], [apply], lines, 'dc', 1).failures[0].reason,
    'conflicting host reads',
  );
  assert.equal(
    verifyResyncSidecars([read], [{ ...apply, hleBytes: 9124 }], lines, 'dc', 1).failures[0].reason,
    'sidecar mismatch',
  );
});
