import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { resyncExtrasProbeInitScript } from './resync-extras-probe.mjs';
import { socketFollowUpEvidence, verifyResyncSidecars } from './resync-sidecar-evidence.mjs';
import { reportSocketFollowUp } from './socket-follow-up-mesh.mjs';

const state = (frame) => ({ frame, fp: 18, words: Array(18).fill(0), hle: 'abcd', hleBytes: 9120 });
const ready = (source) => `resync ready (full, 824KB wire, source=${source}, answerFor=1)`;
const applied = (id, frame) => `sync #${id} applied (frame ${frame} -> ${frame}, next in 120f)`;

test('socket probe records the outgoing sidecars and request with a digest of the HLE bytes', () => {
  const window = {};
  runInNewContext(`(${resyncExtrasProbeInitScript})(null)`, { window, atob, setInterval: () => {} });
  const probe = window.__knResyncExtras;
  probe.recordSocketSend({ frame: 40, requestId: 7, targetSid: 'p2', hiddenWords: Array(18).fill(3), hle: 'AAH/' });
  const sent = probe.socketSends[0];
  assert.equal(sent.frame, 40);
  assert.equal(sent.answerFor, 7);
  assert.equal(sent.targetSid, 'p2');
  assert.deepEqual(sent.words, Array(18).fill(3));
  assert.equal(sent.hle, 'afaf581f');
  assert.equal(sent.hleBytes, 3);
});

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
    { resync: 3, frame: 40, answerFor: 1 },
    { resync: 4, frame: 40, answerFor: 1 },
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

test('a late dropped DC answer does not make the later socket apply ambiguous', () => {
  const lines = [
    'resync ready (full, 0KB wire, source=dc, answerFor=2 newest=3 endsRequest=false)',
    'SYNC-LATE-ANSWER-DROPPED f=3807 answerFor=2 newest=3 frame=3789 asked=-1 target=-1',
    'resync ready (full, 1458KB wire, source=socket, answerFor=3 newest=3 endsRequest=true)',
    applied(2, 3800),
  ];
  assert.equal(verifyResyncSidecars([state(3800)], [{ ...state(3800), resync: 2 }], lines, 'socket', 1).passed, true);
  lines[1] = lines[1].replace('answerFor=2', 'answerFor=9');
  assert.equal(verifyResyncSidecars([state(3800)], [{ ...state(3800), resync: 2 }], lines, 'socket', 1).passed, false);
});

test('socket evidence ignores the previous DC watch and its needed event', () => {
  const lines = [
    '1\t1\tf=3789\treceived socket sync-request-full from guest',
    '2\t2\tf=3789\tSYNC-FOLLOW-UP-NEEDED target=guest frame=3789 delay=2: differed',
    '3\t3\tf=3784\tC-REPLAY start: depth=5',
    '4\t4\tf=3800\tSYNC-FOLLOW-UP-WATCH target=guest frame=3800 delay=2 owed=0: sent unconfirmed',
    '5\t5\tf=3800\thost kn_sync_read: 8204KB',
    '6\t6\tf=3803\tsocket sync sent to slot=1: full frame=3800',
    '7\t7\tf=3804\tSYNC-FOLLOW-UP-SKIPPED target=guest frame=3800 request=3',
  ];
  assert.deepEqual(socketFollowUpEvidence(lines), { received: 0, watch: 3, needed: -1, skipped: 6, reached: false });
  lines.push('8\t8\tf=3804\tSYNC-FOLLOW-UP-NEEDED target=guest frame=3800 delay=2: differed');
  assert.deepEqual(socketFollowUpEvidence(lines), { received: 0, watch: 3, needed: 7, skipped: 6, reached: true });
});

test('the affected no-watch build still records a replay of its socket answer', () => {
  const lines = [
    '1\t1\tf=40\treceived socket sync-request-full from guest',
    '2\t2\tf=40\thost kn_sync_read: 8204KB',
    '3\t3\tf=42\tsocket sync sent to slot=1: full frame=40',
    '4\t4\tf=39\tC-REPLAY start: depth=1',
  ];
  assert.deepEqual(socketFollowUpEvidence(lines), { received: 0, watch: -1, reached: true });
});

test('socket evidence selects the request delivered by the fixture', () => {
  const lines = [
    '1\t1\tf=30\treceived socket sync-request-full from guest',
    '2\t2\tf=30\thost kn_sync_read: 8204KB',
    '3\t3\tf=32\tsocket sync sent to slot=1: full frame=30',
    '4\t4\tf=40\treceived socket sync-request-full from guest',
    '5\t5\tf=40\tSYNC-FOLLOW-UP-WATCH target=guest frame=40 delay=2 owed=0: sent unconfirmed',
    '6\t6\tf=40\thost kn_sync_read: 8204KB',
    '7\t7\tf=42\tsocket sync sent to slot=1: full frame=40',
    '8\t8\tf=39\tSYNC-FOLLOW-UP-NEEDED target=guest frame=40 delay=2: differed',
  ];
  assert.equal(socketFollowUpEvidence(lines, 1).reached, false);
  assert.deepEqual(socketFollowUpEvidence(lines, 4), { received: 3, watch: 4, needed: 7, skipped: -1, reached: true });
  assert.equal(socketFollowUpEvidence(lines, null).reached, false);
});

test('a dropped request cannot clear multiple ambiguous stages with that id', () => {
  const lines = [ready('dc'), ready('socket'), 'SYNC-LATE-ANSWER-DROPPED f=41 answerFor=1 newest=2', applied(2, 40)];
  assert.equal(verifyResyncSidecars([state(40)], [{ ...state(40), resync: 2 }], lines, 'socket', 1).passed, false);
});

test('mesh evidence binds both applies and the replay to the original socket recipient', () => {
  const sync = (lines) => lines.map((line, i) => `${i + 1}\t${line}`).join('\n');
  const readyFor = (id) => `0\tf=60\tresync ready (full, source=socket, answerFor=${id})`;
  const first = '4\t0\tf=60\tsync #3 applied (frame 50 -> 60, next in 10f)';
  const fault = {
    hostAt: 0,
    guestAt: 0,
    requesterSid: 'p2',
    requestId: 7,
    socketSendsBefore: 0,
    tag: 45,
    gate: { failedBefore: 0, frames: [45], releasedAt: 123, held: 2 },
    failedAfter: 0,
    firstApply: first,
  };
  const original = state(50);
  const updated = { ...state(50), fp: 19, hle: '4321', words: [1, ...Array(17).fill(0)] };
  const socketSends = [original, updated].map((read) => ({ ...read, targetSid: 'p2', answerFor: 7 }));
  const host = {
    sync: sync([
      '0\tf=45\treceived socket sync-request-full from p2',
      '0\tf=51\tsocket sync sent to slot=1: full frame=50',
      '0\tf=53\tSYNC-FOLLOW-UP-NEEDED target=p2 frame=50 delay=2: slot 2 f=45 differed',
      '0\tf=47\tC-REPLAY start: depth=5',
      '0\tf=56\tcoord sync dispatch: 1 guest(s) at frame 56 (1 over the socket)',
      '0\tf=56\tsocket sync sent to slot=1: full frame=50',
    ]),
    resyncExtras: { stillWrapped: true, reads: [original, updated], socketSends },
  };
  const guest = {
    sync: sync([
      '0\tf=40\tsync #2 applied (frame 40 -> 40, next in 10f)',
      '0\tf=42\tsent socket sync-request-full to host',
      readyFor(7),
      first.split('\t').slice(1).join('\t'),
      readyFor(7),
      '0\tf=63\tsync #4 applied (frame 50 -> 63, next in 10f)',
    ]),
    resyncExtras: {
      stillWrapped: true,
      applies: [
        { ...original, resync: 3 },
        { ...updated, resync: 4 },
      ],
    },
  };
  const report = (fault, host, guest) =>
    reportSocketFollowUp(fault, host, guest, (line) => Number(line.split('\t')[0]));
  const good = report(fault, host, guest);
  assert.equal(good.passed, true);
  assert.equal(good.recoveredAt, 63);
  assert.equal(report({ ...fault, firstApply: guest.sync.split('\n')[0] }, host, guest).passed, false);
  assert.equal(report(fault, { ...host, sync: host.sync.replace('target=p2', 'target=p3') }, guest).passed, false);
  const swappedRequest = guest.sync.split('\n');
  swappedRequest[4] = `5\t${readyFor(8)}`;
  swappedRequest.push(`7\t${readyFor(7)}`);
  const differentRequest = { ...guest, sync: swappedRequest.join('\n') };
  const unrelated = report(fault, host, differentRequest);
  assert.equal(unrelated.passed, false);
  assert.deepEqual(
    unrelated.verified.failures.map(({ reason }) => reason),
    ['different request'],
  );
  const reversed = { ...host, resyncExtras: { ...host.resyncExtras, socketSends: socketSends.toReversed() } };
  assert.equal(report(fault, reversed, guest).passed, false);
  const extra = { ...host, resyncExtras: { ...host.resyncExtras, socketSends: [...socketSends, socketSends[0]] } };
  assert.equal(report(fault, extra, guest).passed, false);
  assert.equal(report({ ...fault, failedAfter: 1 }, host, guest).passed, false);
});
