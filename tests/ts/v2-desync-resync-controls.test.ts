import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { createInputSab } from '../../web/input/input-sab.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import { mountPlayChromeRuntime } from '../../web/play/play-chrome-runtime.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { PlayUiViewModel } from '../../web/play/play-ui.ts';
import { PlaySessionController } from '../../web/play/session-controller.ts';
import { initShellState, shellView, type ShellRole, type ShellState } from '../../web/play/shell-machine.ts';
import { RoomWsClient, type MinimalWebSocket } from '../../web/transport/room-ws-client.ts';

function makeRoomView(attemptId: number, state: 'lobby' | 'playing' = 'playing'): RoomView {
  return {
    roomId: 'RESY01',
    roomVersion: attemptId + 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId,
    delay: 2,
    gameId: 'ssb64',
    romSha256: 'a'.repeat(64),
    sessionSaveHash: null,
    seats: [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: slot < 2 ? `p${slot}` : null,
      name: slot < 2 ? `P${slot + 1}` : null,
      seatGeneration: 1,
      connected: slot < 2,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: slot < 2,
      sealedAtFrame: null,
    })),
    spectatorCount: 0,
    state,
  };
}

test('toolbar-resync visibility follows playing non-spectator non-streaming state', () => {
  const hostPlay = shellView({ ...initShellState(), screen: 'playing', role: 'host', mode: 'rollback' });
  const guestPlay = shellView({ ...initShellState(), screen: 'playing', role: 'guest', mode: 'classic' });
  const streamPlay = shellView({ ...initShellState(), screen: 'playing', role: 'host', mode: 'streaming' });
  const specPlay = shellView({ ...initShellState(), screen: 'playing', role: 'spectator', mode: 'rollback' });
  const hostLobby = shellView({ ...initShellState(), screen: 'lobby', role: 'host', mode: 'rollback' });

  assert.equal(hostPlay.shown[PLAY_IDS.toolbarResync], true);
  assert.equal(guestPlay.shown[PLAY_IDS.toolbarResync], true);
  assert.equal(streamPlay.shown[PLAY_IDS.toolbarResync], false);
  assert.equal(specPlay.shown[PLAY_IDS.toolbarResync], false);
  assert.equal(hostLobby.shown[PLAY_IDS.toolbarResync], false);
});

test('toolbar-resync menu button enforces host opt-resync=off, guest 5s cooldown, and overlay close', () => {
  const resyncBtn = new EventTarget();
  const optResync = Object.assign(new EventTarget(), { value: 'auto' });
  const els = new Map<string, EventTarget>([
    [PLAY_IDS.toolbarResync, resyncBtn],
    [PLAY_IDS.optResync, optResync],
  ]);
  // SAFETY: minimal Document stub supplying getElementById for mountPlayChromeRuntime.
  const doc = Object.assign(new EventTarget(), {
    getElementById: (id: string) => els.get(id) ?? null,
  }) satisfies object as Document;

  let now = 10_000;
  let role: ShellRole = 'guest';
  let manualCalls = 0;
  const dispatched: string[] = [];
  const toasts: Array<readonly [string, string]> = [];
  const shellBinder = {
    getState: (): ShellState => ({
      ...initShellState({ role }),
      screen: 'playing',
      activeOverlay: PLAY_IDS.moreDropdown,
    }),
    dispatch: (ev: { type: string }): ShellState => {
      dispatched.push(ev.type);
      return { ...initShellState({ role }), screen: 'playing' };
    },
  };

  const rt = mountPlayChromeRuntime({
    doc,
    notices: {
      showToast: (msg, tone) => {
        toasts.push([msg, tone ?? 'info']);
        return true;
      },
      setHostWait: () => {},
      setReconnecting: () => {},
      showMatchRecovery: () => '',
    },
    getShellBinder: () => shellBinder,
    onManualResync: () => {
      manualCalls += 1;
      return true;
    },
    nowMs: () => now,
  });

  // Guest first click succeeds and shows toast
  resyncBtn.dispatchEvent(new Event('click'));
  assert.equal(manualCalls, 1);
  assert.equal(dispatched.at(-1), 'CLOSE_OVERLAY');
  assert.deepEqual(toasts.at(-1), ['Resync requested…', 'info']);

  // Guest click within 5s cooldown is rate-limited
  now += 2_000;
  resyncBtn.dispatchEvent(new Event('click'));
  assert.equal(manualCalls, 1);
  assert.match(toasts.at(-1)?.[0] ?? '', /wait 3s/i);
  assert.equal(toasts.at(-1)?.[1], 'warn');

  // New attempt clears guest cooldown immediately
  rt.syncRoomView(makeRoomView(2, 'playing'));
  resyncBtn.dispatchEvent(new Event('click'));
  assert.equal(manualCalls, 2);

  // Host with opt-resync='off' gets warning toast and does not invoke onManualResync
  role = 'host';
  optResync.value = 'off';
  resyncBtn.dispatchEvent(new Event('click'));
  assert.equal(manualCalls, 2);
  assert.deepEqual(toasts.at(-1), ['Resync is turned off for this match', 'warn']);

  // Host with opt-resync='manual' invokes onManualResync immediately (no guest cooldown)
  optResync.value = 'manual';
  resyncBtn.dispatchEvent(new Event('click'));
  resyncBtn.dispatchEvent(new Event('click'));
  assert.equal(manualCalls, 4);

  rt.dispose();
});

test('PlayUiViewModel honors shouldShowDesyncBanner so manual/off modes suppress popup banner', () => {
  const net = new LocalFakeNetwork(3, { baseLatencyFrames: 0, jitterFrames: 0, lossRate: 0 });
  const peer0 = net.createPeer(0);
  const wsClient = new RoomWsClient({
    url: 'wss://example.test/api/v2/rooms/RESY01/ws',
    pid: 'p0',
    name: 'Host',
    role: 'player',
    sfuOnlyPreferred: false,
    capabilities: ['rollback-v2'],
    createWebSocket: (): MinimalWebSocket => ({
      readyState: 1,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: () => {},
      close: () => {},
    }),
    scheduleReconnect: () => {},
    onRoomView: () => {},
  });
  wsClient.connect();
  const controller = new PlaySessionController({
    localPid: 'p0',
    wsClient,
    transport: peer0,
    inputSab: createInputSab(),
    audioSab: createAudioRingSab(1024),
  });
  let allowBanner = false;
  const vm = new PlayUiViewModel({
    controller,
    shouldShowDesyncBanner: () => allowBanner,
  });
  vm.applyRoomView(makeRoomView(1, 'playing'));

  // Manual/off mode: notice recorded, banner stays hidden
  vm.applyDesyncNotice({ attemptId: 1, frame: 90, localRdramHash: 0x1111, remoteRdramHash: 0x2222, remoteSlot: 1 });
  assert.equal(vm.getState().desyncNotice?.frame, 90);
  assert.equal(vm.getState().desyncBannerVisible, false);

  // Auto mode: notice pops up banner
  allowBanner = true;
  vm.applyDesyncNotice({ attemptId: 1, frame: 120, localRdramHash: 0x3333, remoteRdramHash: 0x4444, remoteSlot: 1 });
  assert.equal(vm.getState().desyncNotice?.frame, 120);
  assert.equal(vm.getState().desyncBannerVisible, true);

  controller.close();
});
