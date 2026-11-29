import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startSpectatorOffer } from '../../web/src/page/peer-connection.ts';

const waitFor = async (ready: () => boolean) => {
  const until = Date.now() + 1000;
  while (!ready() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(ready(), 'the media negotiation made progress');
};

function connection() {
  const sent: Parameters<Parameters<typeof startSpectatorOffer>[1]['emit']>[1][] = [];
  const errors: unknown[] = [];
  let offers = 0;
  let descriptions = 0;
  let current = true;
  const pc = {
    signalingState: 'stable',
    async createOffer() {
      offers++;
      return { type: 'offer' as const, sdp: 'same media SDP' };
    },
    async setLocalDescription(_offer: RTCSessionDescriptionInit) {
      descriptions++;
      pc.signalingState = 'have-local-offer';
    },
  };
  const socket: Parameters<typeof startSpectatorOffer>[1] = {
    emit: (_event, payload) => {
      sent.push(payload);
    },
  };
  const start = () => {
    // SAFETY: this fixture supplies every RTCPeerConnection member used by the offer effect.
    const offer = startSpectatorOffer(
      pc as RTCPeerConnection,
      socket,
      'viewer',
      () => current,
      (e) => errors.push(e),
      () => 5,
    );
    test.after(offer.cancel);
    return offer;
  };
  return {
    pc,
    start,
    sent,
    errors,
    replace: () => {
      current = false;
    },
    counts: () => ({ offers, descriptions }),
  };
}

test('missing media acknowledgement resends the same SDP without replacing or renegotiating', async () => {
  const c = connection();
  const offer = c.start();
  await waitFor(() => c.sent.length >= 2);
  assert.deepEqual(c.sent[1], c.sent[0]);
  assert.deepEqual(c.counts(), { offers: 1, descriptions: 1 });
  c.pc.signalingState = 'stable';
  const count = c.sent.length;
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(c.sent.length, count, 'the accepted answer ends retries');
  offer.cancel();
});

test('a replaced owner cannot send a pending retry', async () => {
  const c = connection();
  c.start();
  await waitFor(() => c.sent.length > 0);
  c.replace();
  const count = c.sent.length;
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(c.sent.length, count);
});

test('cancellation while an offer is being created prevents the native description and signal', async () => {
  const c = connection();
  let finish!: (value: { type: 'offer'; sdp: string }) => void;
  c.pc.createOffer = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const offer = c.start();
  await waitFor(() => !!finish);
  offer.cancel();
  finish({ type: 'offer', sdp: 'stale' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(c.counts().descriptions, 0);
  assert.equal(c.sent.length, 0);
});

test('cancellation during native description installation prevents its signal', async () => {
  const c = connection();
  let finish!: () => void;
  c.pc.setLocalDescription = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const offer = c.start();
  await waitFor(() => !!finish);
  offer.cancel();
  finish();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(c.sent.length, 0);
});

test('an initial local offer failure retains its retry instead of leaving the viewer waiting', async () => {
  const c = connection();
  const create = c.pc.createOffer;
  let failed = false;
  c.pc.createOffer = () => {
    if (!failed) {
      failed = true;
      return Promise.reject(new Error('temporary offer failure'));
    }
    return create();
  };
  c.start();
  await waitFor(() => c.sent.length > 0);
  assert.equal(c.errors.length, 1);
  assert.deepEqual(c.counts(), { offers: 1, descriptions: 1 });
});
