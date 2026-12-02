import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  answerApplies,
  candidateApplies,
  newPageId,
  offerApplies,
  readAttemptId,
  shouldOfferOnHeal,
  signalApplies,
} from '../../web/src/attempt-id.ts';
import { KNCore } from '../../web/src/index.ts';

test('attempt ids are read only when well formed; a page id is new each time', () => {
  assert.deepEqual(readAttemptId({ page: 'abc', attempt: 3 }), { page: 'abc', attempt: 3 });
  assert.equal(readAttemptId(undefined), null);
  assert.equal(readAttemptId({ page: '', attempt: 1 }), null);
  assert.equal(readAttemptId({ page: 'abc', attempt: 0 }), null);
  assert.equal(readAttemptId({ page: 'abc', attempt: 1.5 }), null);
  assert.equal(readAttemptId({ page: 'x'.repeat(65), attempt: 1 }), null);
  assert.equal(readAttemptId({ page: 'abc' }), null);
  assert.notEqual(newPageId(), newPageId());
  assert.match(newPageId(), /^[0-9a-f]{18}$/);
});

test('H15 attemptId guard drops stale offers, answers, and candidates while preserving legacy interop', () => {
  const a1 = { page: 'p1', attempt: 1 };
  const a2 = { page: 'p1', attempt: 2 };
  const b1 = { page: 'p2', attempt: 1 };

  // Offers: reject strictly older attempt from the same page; allow newer, same (renegotiation), different page, or legacy.
  assert.equal(offerApplies(a2, a1), false);
  assert.equal(offerApplies(a2, a2), true);
  assert.equal(offerApplies(a1, a2), true);
  assert.equal(offerApplies(a2, b1), true);
  assert.equal(offerApplies(null, a1), true);
  assert.equal(offerApplies(a2, null), true);

  // Answers: require awaitingAnswer=true AND exact match when incoming carries attemptId.
  assert.equal(answerApplies(true, a2, a2), true);
  assert.equal(answerApplies(true, a2, a1), false);
  assert.equal(answerApplies(true, a2, b1), false);
  assert.equal(answerApplies(false, a2, a2), false);
  assert.equal(answerApplies(true, null, a2), false);
  assert.equal(answerApplies(true, a2, null), true);

  // Candidates: require exact match when both held and incoming carry attemptId; allow pre-offer or legacy.
  assert.equal(candidateApplies(a2, a2), true);
  assert.equal(candidateApplies(a2, a1), false);
  assert.equal(candidateApplies(a2, b1), false);
  assert.equal(candidateApplies(null, a1), true);
  assert.equal(candidateApplies(a2, null), true);

  // signalApplies convenience dispatcher
  assert.equal(signalApplies('offer', { held: a2, incoming: a1 }), false);
  assert.equal(signalApplies('answer', { awaitingAnswer: true, held: a2, incoming: a2 }), true);
  assert.equal(signalApplies('answer', { awaitingAnswer: false, held: a2, incoming: a2 }), false);
  assert.equal(signalApplies('candidate', { held: a2, incoming: a1 }), false);
});

test('shouldOfferOnHeal picks lower slot as sole initiator and falls back to true if unknown', () => {
  assert.equal(shouldOfferOnHeal(0, 1), true);
  assert.equal(shouldOfferOnHeal(1, 2), true);
  assert.equal(shouldOfferOnHeal(2, 1), false);
  assert.equal(shouldOfferOnHeal(1, 0), false);
  assert.equal(shouldOfferOnHeal(null, 1), true);
  assert.equal(shouldOfferOnHeal(0, undefined), true);
});

test('KNCore.attemptId exports the pure guard and no longer exports dead peerDriver/peerConnection', () => {
  assert.equal(KNCore.attemptId.newPageId, newPageId);
  assert.equal(KNCore.attemptId.readAttemptId, readAttemptId);
  assert.equal(KNCore.attemptId.offerApplies, offerApplies);
  assert.equal(KNCore.attemptId.answerApplies, answerApplies);
  assert.equal(KNCore.attemptId.candidateApplies, candidateApplies);
  assert.equal(KNCore.attemptId.signalApplies, signalApplies);
  assert.equal(KNCore.attemptId.shouldOfferOnHeal, shouldOfferOnHeal);
  assert.equal('peerDriver' in KNCore, false);
  assert.equal('createPeerConnection' in KNCore, false);
});
