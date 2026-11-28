import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { isOlderAttempt, readAttemptId } from '../../web/src/attempt-id.ts';
import { signalDisposition } from '../../web/src/peer-signaling.ts';
import type { WirePayload } from '../../web/src/wire.ts';
import { createPeerDriver } from '../../web/src/peer-driver.ts';
import { addBufferedCandidate, createAndSendAnswer, drainCandidates } from '../../web/src/page/peer-connection.ts';
import { PEER_TIMING } from '../../web/src/peer-connection.ts';

const engine = readFileSync(new URL('../../web/static/netplay-rollback.js', import.meta.url), 'utf8');
const section = (from: string, to: string) => {
  const start = engine.indexOf(from);
  const end = engine.indexOf(to, start);
  assert.ok(start >= 0 && end > start);
  return engine.slice(start, end);
};
const retry = section('  const _stopPeerReconnect =', '  // -- Helper: get active player peers');
const owns = section('  const _ownsPeerConnection =', '  const _acceptLockstepChannel =');

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

for (const interrupted of ['createOffer', 'setLocalDescription'] as const) {
  test(`a recovered connection cannot publish an obsolete offer after ${interrupted}`, async () => {
    const blocked = deferred();
    const entered = deferred();
    const descriptions: string[] = [];
    const signals: string[] = [];
    const pc = {
      localDescription: { type: 'offer' },
      async createOffer() {
        if (interrupted === 'createOffer') {
          entered.resolve();
          await blocked.promise;
        }
        return this.localDescription;
      },
      async setLocalDescription() {
        descriptions.push('offer');
        if (interrupted === 'setLocalDescription') {
          entered.resolve();
          await blocked.promise;
        }
      },
    };
    const peer = { slot: 1, reconnecting: true, pc };
    const driver = createPeerDriver({ page: 'mine', mySlot: () => 0, offersMade: () => 0, log: () => {} });
    const context = {
      window: { KNCore: { peerTiming: PEER_TIMING } },
      _peers: { sid: peer },
      _phase: 5,
      PHASE_RUNNING: 5,
      _knownPlayers: {},
      _peerDriver: () => driver,
      _offerCounts: new Map(),
      _offerCountKey: (slot: number) => slot,
      KNShared: { resetPeerConnection() {} },
      _getIceServers: () => [],
      _syncLog() {},
      setStatus() {},
      _signalSocket: {
        emit(name: string) {
          signals.push(name);
        },
      },
      createOutgoingPeerChannels() {},
    };
    try {
      runInNewContext(owns + retry + "\nattemptReconnect('sid');", context);
      await entered.promise;
      peer.reconnecting = false;
      blocked.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(signals, []);
      if (interrupted === 'createOffer') assert.deepEqual(descriptions, []);
    } finally {
      driver.stop();
    }
  });
}

const answeringPage = (driveDeadline = false) => {
  const driver = driveDeadline
    ? createPeerDriver({
        page: 'hi',
        mySlot: () => 1,
        offersMade: () => 0,
        log() {},
        timing: { ...PEER_TIMING, giveUpAfterMs: 50 },
      })
    : null;
  const drive = (event: Parameters<NonNullable<typeof driver>['close']>[1]) =>
    driver?.close(driver.open(0, 'lower'), event);
  drive({ type: 'offer', page: 'lo', attempt: 1, mode: 'first', underEarlierId: false });
  drive({ type: 'opened', page: 'lo', attempt: 1 });
  driver?.matchStarted();
  const signal = section('  async function onWebRTCSignal(', '  // -- Data channel');
  const remotePause = deferred();
  const answerPause = deferred();
  const pcWaitingOnAnswer = deferred();
  let holdRemote = false;
  let holdAnswer = false;
  const makePc = () => ({
    connectionState: 'connecting',
    closes: 0,
    answers: 0,
    _knAttempt: { page: 'lo', attempt: 2 },
    descriptions: new Array<string>(),
    candidates: new Array<string>(),
    async addIceCandidate(candidate: RTCIceCandidateInit) {
      this.candidates.push(candidate.candidate ?? '');
    },
    async setRemoteDescription(description: RTCSessionDescriptionInit) {
      this.descriptions.push(description.sdp ?? '');
      if (holdRemote) {
        holdRemote = false;
        await remotePause.promise;
      }
    },
    async createAnswer() {
      this.answers++;
      return { type: 'answer' };
    },
    async setLocalDescription() {
      if (holdAnswer) {
        holdAnswer = false;
        pcWaitingOnAnswer.resolve();
        await answerPause.promise;
      }
    },
    close() {
      this.closes++;
    },
  });
  const peer = {
    slot: 0,
    reconnecting: false,
    pc: makePc(),
    remoteDescSet: false,
    pendingCandidates: new Array<RTCIceCandidateInit>(),
  };
  type PeerEntries = { lower?: typeof peer; earlier?: typeof peer };
  const peers: PeerEntries = { lower: peer };
  const entryActions: string[] = [];
  const drained = new Array<typeof peer.pc>();
  const signals: number[] = [];
  const dropped: string[] = [];
  const deadlineReached = deferred();
  const deadlines: { deadlineMs: number; onDeadline: () => void }[] = [];
  const runtime: {
    answer: (signal: WirePayload) => Promise<void>;
    stop: (entry: typeof peer) => void;
  } = runInNewContext(owns + retry + signal + '\n({ answer: onWebRTCSignal, stop: _stopPeerReconnect })', {
    window: {
      KNCore: {
        peerTiming: PEER_TIMING,
        attemptId: { isOlderAttempt },
        signalDisposition,
        startGroup: {
          startDeadline(wait: (typeof deadlines)[number]) {
            deadlines.push(wait);
            return { cancel() {} };
          },
        },
      },
    },
    _peers: peers,
    _knownPlayers: {},
    _peerKey: (key: string) => (key === 'lower' && peers.earlier ? 'earlier' : key),
    _lastUsersUpdated: null,
    _evictPeer(key: keyof typeof peers) {
      entryActions.push(`evict ${key}`);
      delete peers[key];
    },
    createPeer(key: keyof typeof peers) {
      entryActions.push(`create ${key}`);
      peers[key] = peer;
    },
    _readAttemptId: readAttemptId,
    _syncLog() {},
    _meshCore() {},
    _meshCompare() {},
    _peerDriver: () => driver,
    queueMicrotask,
    _isPeerPendingLateJoin: () => false,
    _slotOfKey: () => 0,
    _phase: 5,
    PHASE_GAME_STARTED: 4,
    PHASE_RUNNING: 5,
    _signalSocket: {
      emit(_name: string, data: { attemptId: { attempt: number } }) {
        signals.push(data.attemptId.attempt);
      },
    },
    _getIceServers: () => [],
    _isSpectator: false,
    _isValidPlayerSlot: (slot: number) => slot >= 0 && slot <= 3,
    _armHostAnswerDeadline() {},
    STARTUP_HOST_AFTER_OFFER_MS: 16000,
    RTCSessionDescription: class {
      constructor(description: RTCSessionDescriptionInit) {
        Object.assign(this, description);
      }
    },
    installPeerDataChannelHandlers() {},
    KNShared: {
      resetPeerConnection() {
        entryActions.push('reset');
        peer.pc = makePc();
      },
      drainCandidates(held: Parameters<typeof drainCandidates>[0]) {
        drained.push(peer.pc);
        return drainCandidates(held);
      },
      addBufferedCandidate,
      createAndSendAnswer,
    },
    hardDisconnectPeer(sid: string) {
      dropped.push(sid);
      deadlineReached.resolve();
    },
    setStatus(message: string) {
      assert.fail(message);
    },
  });
  const offer = (attempt: number) =>
    runtime.answer({ sender: 'lower', reconnect: true, offer: { type: 'offer' }, attemptId: { page: 'lo', attempt } });
  return {
    peer,
    offer,
    receive: runtime.answer,
    reconnect() {
      runtime.stop(peer);
      drive({ type: 'opened', ...peer.pc._knAttempt });
    },
    driver,
    deadlineReached: deadlineReached.promise,
    drained,
    deadlines,
    dropped,
    signals,
    entryActions,
    rekeyEntry(key: 'earlier' | null) {
      delete peers.lower;
      if (key) peers[key] = peer;
    },
    remotePause,
    answerPause,
    pcWaitingOnAnswer,
    holdRemote: () => {
      holdRemote = true;
    },
    holdAnswer: () => {
      holdAnswer = true;
    },
  };
};

test('a reply without an entry is dropped and a reconnect offer can make an entry', async () => {
  const page = answeringPage();
  page.rekeyEntry(null);
  await page.receive({ sender: 'lower', candidate: { candidate: 'late' } });
  assert.deepEqual(page.entryActions, []);
  await page.offer(2);
  assert.deepEqual(page.entryActions, ['create lower', 'reset']);
  assert.deepEqual(page.signals, [2]);
});

test("a fresh offer replaces an entry kept under the sender's earlier socket ID", async () => {
  const page = answeringPage();
  page.rekeyEntry('earlier');
  await page.receive({ sender: 'lower', offer: { type: 'offer' }, attemptId: { page: 'new', attempt: 1 } });
  assert.deepEqual(page.entryActions, ['evict earlier', 'create lower']);
  assert.deepEqual(page.signals, [1]);
});

test('a replacement offer before local loss gets one give-up across unanswered replacements', async () => {
  const { peer, offer, deadlines, dropped } = answeringPage();
  await offer(1);
  const first = peer.pc;
  await offer(2);
  const second = peer.pc;
  assert.equal(peer.reconnecting, true);
  const answerWaits = deadlines.filter((wait) => wait.deadlineMs === PEER_TIMING.answerAfterMs);
  assert.equal(answerWaits.length, 2);
  answerWaits[0]!.onDeadline();
  assert.equal(second.closes, 0);
  answerWaits[1]!.onDeadline();
  assert.equal(first.closes, 0);
  assert.equal(second.closes, 1);
  const giveUps = deadlines.filter((wait) => wait.deadlineMs > PEER_TIMING.answerAfterMs);
  assert.equal(giveUps.length, 1);
  giveUps[0]!.onDeadline();
  assert.deepEqual(dropped, ['lower']);
});

test('the peer machine gives up on unanswered replacements without an engine timer', { timeout: 1000 }, async (t) => {
  const page = answeringPage(true);
  t.after(() => page.driver?.stop());
  await page.offer(2);
  await page.offer(3);
  assert.deepEqual(
    page.deadlines.map((wait) => wait.deadlineMs),
    [PEER_TIMING.answerAfterMs, PEER_TIMING.answerAfterMs],
  );
  await page.deadlineReached;
  assert.deepEqual(page.dropped, ['lower']);
});

test('reopening the channel ends the machine-owned wait', async (t) => {
  const page = answeringPage(true);
  t.after(() => page.driver?.stop());
  await page.offer(2);
  page.reconnect();
  assert.deepEqual(page.driver?.status().watched, [{ slot: 0, state: 'open' }]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(page.dropped, []);
});

test('an unnumbered signal hands the current wait back to the engine', async (t) => {
  const page = answeringPage(true);
  t.after(() => page.driver?.stop());
  await page.offer(2);
  assert.equal(page.deadlines.length, 1);
  await page.receive({ sender: 'lower', candidate: { candidate: 'legacy' } });
  const giveUps = page.deadlines.filter((wait) => wait.deadlineMs > PEER_TIMING.answerAfterMs);
  assert.equal(giveUps.length, 1);
  assert.ok(giveUps[0]!.deadlineMs <= PEER_TIMING.giveUpAfterMs);
  giveUps[0]!.onDeadline();
  assert.deepEqual(page.dropped, ['lower']);
});

test('overlapping incoming replacement descriptions can only answer the current offer', async () => {
  const page = answeringPage();
  page.holdRemote();
  const first = page.offer(1);
  const stale = page.peer.pc;
  await page.offer(2);
  page.remotePause.resolve();
  await first;
  assert.equal(stale.answers, 0);
  assert.equal(page.peer.pc.answers, 1);
  assert.deepEqual(page.signals, [2]);
});

test('an answer finishing after its connection was replaced cannot signal the old attempt', async () => {
  const page = answeringPage();
  page.holdAnswer();
  const first = page.offer(1);
  await page.pcWaitingOnAnswer.promise;
  await page.offer(2);
  page.answerPause.resolve();
  await first;
  assert.deepEqual(page.signals, [2]);
});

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

for (const kind of ['answer', 'candidate'] as const) {
  test(`a delayed ${kind} from a previous numbered attempt cannot touch the replacement`, async () => {
    const page = answeringPage();
    page.peer.reconnecting = true;
    const send = (name: string, id?: { page: string; attempt: number }) =>
      page.receive({
        sender: 'lower',
        [kind]: kind === 'answer' ? { type: kind, sdp: name } : { candidate: name },
        attemptId: id,
      });
    await send('stale', { page: 'lo', attempt: 1 });
    assert.deepEqual(page.peer.pc.descriptions, []);
    assert.deepEqual(page.peer.pendingCandidates, []);
    assert.deepEqual(page.drained, []);
    page.peer.remoteDescSet = true;
    await send('stale', { page: 'lo', attempt: 1 });
    await send('current', { page: 'lo', attempt: 2 });
    await send('legacy');
    await send('unknown-page', { page: 'other', attempt: 1 });
    await send('ahead', { page: 'lo', attempt: 3 });
    assert.deepEqual(kind === 'answer' ? page.peer.pc.descriptions : page.peer.pc.candidates, [
      'current',
      'legacy',
      'unknown-page',
      'ahead',
    ]);
  });
}

test('a valid answer replaced while setting its description cannot drain the new connection', async () => {
  const page = answeringPage();
  page.peer.reconnecting = true;
  page.holdRemote();
  const initial = page.receive({ sender: 'lower', answer: { type: 'answer' }, attemptId: { page: 'lo', attempt: 2 } });
  await page.offer(3);
  const replacement = page.peer.pc;
  page.remotePause.resolve();
  await initial;
  assert.deepEqual(page.drained, [replacement]);
});
