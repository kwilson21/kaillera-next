import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { addBufferedCandidate, createAndSendAnswer, drainCandidates } from '../../web/src/page/peer-connection.ts';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test('an ICE batch being drained belongs to the original peer connection', async () => {
  const first = deferred();
  const added: string[] = [];
  const peer = {
    pendingCandidates: [{ candidate: 'a' }, { candidate: 'b' }],
    pc: {
      async addIceCandidate(c: { candidate: string }) {
        added.push('old ' + c.candidate);
        await first.promise;
      },
    },
  };
  const draining: Promise<void> = runInNewContext('drainCandidates(peer)', { peer, drainCandidates });
  peer.pc = {
    async addIceCandidate(c) {
      added.push('new ' + c.candidate);
    },
  };
  first.resolve();
  await draining;
  assert.deepEqual(added, ['old a', 'old b']);
});

test('addBufferedCandidate buffers before remoteDescSet and adds immediately after', async () => {
  const added: RTCIceCandidateInit[] = [];
  const pendingCandidates: RTCIceCandidateInit[] = [];
  const pc = {
    async addIceCandidate(c?: RTCIceCandidateInit) {
      if (c) added.push(c);
    },
  };
  // SAFETY: this fixture supplies every RTCPeerConnection member used by candidate buffering.
  const peer = { pc: pc as RTCPeerConnection, pendingCandidates, remoteDescSet: false };
  await addBufferedCandidate(peer, { candidate: 'early' });
  assert.deepEqual(peer.pendingCandidates, [{ candidate: 'early' }]);
  assert.deepEqual(added, []);
  await drainCandidates(peer);
  assert.deepEqual(added, [{ candidate: 'early' }]);
  await addBufferedCandidate(peer, { candidate: 'live' });
  assert.deepEqual(added, [{ candidate: 'early' }, { candidate: 'live' }]);
});

test('createAndSendAnswer skips emitting if stillCurrent turns false mid-flight', async () => {
  let current = true;
  const sent: unknown[] = [];
  const pc = {
    async createAnswer(): Promise<RTCSessionDescriptionInit> {
      return { type: 'answer', sdp: 'v=0' };
    },
    async setLocalDescription(_desc?: RTCLocalSessionDescriptionInit) {
      current = false;
    },
  };
  // SAFETY: this fixture supplies every RTCPeerConnection member used by createAndSendAnswer.
  await createAndSendAnswer(
    pc as RTCPeerConnection,
    {
      emit: (_event, payload) => {
        sent.push(payload);
      },
    },
    'peer-1',
    { page: 'p1', attempt: 1 },
    () => current,
  );
  assert.deepEqual(sent, []);
});
