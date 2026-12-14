import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../web/static/netplay-rollback.js', import.meta.url), 'utf8');
const start = source.indexOf('  const hardDisconnectPeer = ');
assert.ok(start >= 0, 'hardDisconnectPeer not found');
const hardDisconnectSrc = source.slice(start, source.indexOf('\n  };\n', start) + 5);

interface HarnessOptions {
  playerSlot?: number;
  syncEnabled?: boolean;
  frameNum?: number;
  peers?: Record<string, { slot: number; synthetic?: boolean; pendingLateJoin?: boolean }>;
  activeRoster?: number[];
  scheduledSyncRequests?: Array<{
    targetSid: string;
    targetFrame: number;
    deadlineAt: number;
    followUp?: boolean;
    watch?: { frame: number } | null;
    replayRetry?: { current: () => boolean };
  }>;
}

function harness(opts: HarnessOptions = {}) {
  const {
    playerSlot = 0,
    syncEnabled = true,
    frameNum = 500,
    peers = { p1: { slot: 1 }, p2: { slot: 2 }, p3: { slot: 3 } },
    activeRoster = [0, 1, 2, 3],
    scheduledSyncRequests = [],
  } = opts;

  const logs: string[] = [];
  let clockArmed = 0;
  let rosterBroadcasts = 0;
  const scheduled = scheduledSyncRequests.map((entry) => ({ ...entry }));
  const peerMap: Record<string, { slot: number; synthetic?: boolean; pendingLateJoin?: boolean }> = {};
  for (const [sid, p] of Object.entries(peers)) peerMap[sid] = { ...p };

  const peerInputStarted: Record<number, boolean> = {};
  const lockstepReadyPeers: Record<string, boolean> = {};
  const knownPlayers: Record<string, { playerName: string }> = {};

  const context = vm.createContext({
    PHASE_RUNNING: 5,
    SYNC_COORD_TIMEOUT_MS: 3000,
    _phase: 5,
    _playerSlot: playerSlot,
    _syncEnabled: syncEnabled,
    _frameNum: frameNum,
    _peers: peerMap,
    _activeRoster: new Set(activeRoster),
    _coreSlotsKeptForCut: new Set<number>(),
    _peerInputStarted: peerInputStarted,
    _droppedThisMatch: new Set<string>(),
    _lockstepReadyPeers: lockstepReadyPeers,
    _knownPlayers: knownPlayers,
    _scheduledSyncRequests: scheduled,
    _config: {},
    KNState: { peers: peerMap },
    performance: { now: () => 1000 },
    _isPeerPendingLateJoin: (_sid: string, p: { pendingLateJoin?: boolean }) => !!p?.pendingLateJoin,
    clearStartupConnectWatchdog: () => {},
    clearPeerReconnectTimers: () => {},
    writeInputToMemory: () => {},
    resetPeerState: () => {},
    _peerKey: (sid: string) => sid,
    _syncLog: (msg: string) => logs.push(msg),
    _broadcastRoster: () => {
      rosterBroadcasts++;
    },
    _syncTargetsFor: (targetSid: string | null) =>
      Object.entries(peerMap)
        .filter(([sid, p]) => (!targetSid || sid === targetSid) && !p.pendingLateJoin)
        .map(([sid, peer]) => ({ sid, peer })),
    _armScheduledSyncClock: () => {
      clockArmed++;
    },
    KNEvent: () => {},
    getActivePeers: () => Object.values(peerMap),
    setStatus: () => {},
    _endMatchDropped: () => {},
  });

  const disconnect: (sid: string, options?: { quiet?: boolean; tell?: string }) => void = vm.runInContext(
    `${hardDisconnectSrc}\nhardDisconnectPeer;`,
    context,
  );
  return {
    disconnect,
    scheduled,
    logs,
    clockArmed: () => clockArmed,
    rosterBroadcasts: () => rosterBroadcasts,
  };
}

test('3P/4P active peer drop schedules coordinated broadcast resync to all remaining active guests and arms clock', () => {
  const h = harness({
    frameNum: 612,
    peers: { p1: { slot: 1 }, p2: { slot: 2 }, p3: { slot: 3 } },
    activeRoster: [0, 1, 2, 3],
  });
  h.disconnect('p2');
  assert.equal(h.rosterBroadcasts(), 1);
  assert.equal(h.clockArmed(), 1);
  assert.deepEqual(
    h.scheduled.map((r) => ({ targetSid: r.targetSid, targetFrame: r.targetFrame, deadlineAt: r.deadlineAt })),
    [
      { targetSid: 'p1', targetFrame: 612, deadlineAt: 4000 },
      { targetSid: 'p3', targetFrame: 612, deadlineAt: 4000 },
    ],
  );
  assert.ok(h.logs.some((l) => l.includes('peer-drop resync:') && l.includes('slot=2') && l.includes('guests=1,3')));
});

test('bystander drop clears watch on existing queued followUp and advances targetFrame without touching replayRetry', () => {
  const retryMarker = { current: () => true };
  const h = harness({
    frameNum: 750,
    peers: { p1: { slot: 1 }, p2: { slot: 2 }, p3: { slot: 3 } },
    activeRoster: [0, 1, 2, 3],
    scheduledSyncRequests: [
      { targetSid: 'p1', targetFrame: 700, deadlineAt: 3500, followUp: true, watch: { frame: 695 } },
      { targetSid: 'p3', targetFrame: 710, deadlineAt: 3500, replayRetry: retryMarker },
    ],
  });
  h.disconnect('p2');
  assert.equal(h.clockArmed(), 1);
  assert.equal(h.scheduled.length, 3);
  assert.equal(h.scheduled[0]?.targetSid, 'p1');
  assert.equal(h.scheduled[0]?.watch, null, 'followUp watch must be cleared so drop resync is not skipped');
  assert.equal(h.scheduled[0]?.targetFrame, 750, 'existing targetFrame advances to drop frame');
  assert.equal(h.scheduled[1]?.replayRetry, retryMarker, 'replayRetry entry must not be mutated');
  assert.deepEqual({ ...h.scheduled[2] }, { targetSid: 'p3', targetFrame: 750, deadlineAt: 4000 });
});

test('skips bystander drop resync when quiet, _syncEnabled is false, pending late-join, or 2P (no remaining guests)', () => {
  const quiet = harness();
  quiet.disconnect('p2', { quiet: true });
  assert.equal(quiet.scheduled.length, 0);
  assert.equal(quiet.clockArmed(), 0);

  const disabled = harness({ syncEnabled: false });
  disabled.disconnect('p2');
  assert.equal(disabled.scheduled.length, 0);
  assert.equal(disabled.clockArmed(), 0);

  const pendingLateJoin = harness({
    peers: { p1: { slot: 1 }, p2: { slot: 2, pendingLateJoin: true } },
    activeRoster: [0, 1, 2],
  });
  pendingLateJoin.disconnect('p2');
  assert.equal(pendingLateJoin.scheduled.length, 0);
  assert.equal(pendingLateJoin.clockArmed(), 0);

  const twoPlayer = harness({
    peers: { p1: { slot: 1 } },
    activeRoster: [0, 1],
  });
  twoPlayer.disconnect('p1');
  assert.equal(twoPlayer.scheduled.length, 0);
  assert.equal(twoPlayer.clockArmed(), 0);
});
