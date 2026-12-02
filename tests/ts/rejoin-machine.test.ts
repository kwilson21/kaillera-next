import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createRejoinController,
  stepRejoin,
  type RejoinEvent,
  type RejoinState,
} from '../../web/src/rejoin-machine.ts';
import type { RejoinOutcome } from '../../web/src/rejoin-attempt.ts';

const after = (...events: RejoinEvent[]): RejoinState => {
  let state: RejoinState = 'idle';
  for (const event of events) state = stepRejoin(state, event).state;
  return state;
};
const up: RejoinEvent = { type: 'socketUp', gameOn: true };

test('a socket that connects in the lobby starts no rejoin', () => {
  assert.equal(after(), 'idle');
  assert.equal(after({ type: 'socketUp', gameOn: false }), 'idle');
});

test('a socket that connects under a game starts the rejoin', () => {
  assert.equal(after(up), 'rejoining');
});

test('the rejoin ends with the socket, with the game, and with its own program', () => {
  assert.equal(after(up, { type: 'socketDown' }), 'idle');
  assert.equal(after(up, { type: 'gameOver' }), 'idle');
  assert.equal(after(up, { type: 'socketUp', gameOn: false }), 'idle');
});

test('a newer connection while rejoining cancels the old attempt and starts a new one', () => {
  const step = stepRejoin('rejoining', up);
  assert.equal(step.state, 'rejoining');
  assert.equal(step.cancel, true);
  assert.equal(step.start, true);
});

test('rejoin controller starts on socketUp(gameOn), cancels on socketDown, and delivers only current outcomes', async () => {
  const pendingAnswers: Array<(err: string | null) => void> = [];
  const delivered: RejoinOutcome<{ status?: string }>[] = [];
  const ctl = createRejoinController({
    options: () => ({
      send: (answer) => {
        pendingAnswers.push((err) => answer(err, { status: 'playing' }));
      },
      answerWithinMs: 5000,
      retryAfterMs: 100,
      attempts: 1,
    }),
    deliver: (outcome) => delivered.push(outcome),
  });

  ctl.send(up);
  assert.equal(ctl.state(), 'rejoining');
  assert.equal(pendingAnswers.length, 1);

  // Drop cancels the first attempt; late answer must not be delivered.
  ctl.send({ type: 'socketDown' });
  assert.equal(ctl.state(), 'idle');
  pendingAnswers[0]!(null);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(delivered, []);

  // A fresh socketUp completes normally and delivers once.
  ctl.send(up);
  assert.equal(pendingAnswers.length, 2);
  pendingAnswers[1]!(null);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctl.state(), 'idle');
  assert.deepEqual(delivered, [{ kind: 'resumed', room: { status: 'playing' } }]);
  ctl.stop();
});
