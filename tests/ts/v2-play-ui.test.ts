import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { createInputSab } from '../../web/input/input-sab.ts';
import { LobbyClient, resolveJoinUrl, resolvePlayUrl } from '../../web/lobby/index.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import {
  bindPlayUiDom,
  PlayUiViewModel,
  type ButtonTarget,
  type PlayUiDomElements,
  type TextTarget,
} from '../../web/play/play-ui.ts';
import { PlaySessionController } from '../../web/play/session-controller.ts';
import { mountStreamingRuntime } from '../../web/play/streaming-runtime.ts';
import { RoomWsClient, type MinimalWebSocket } from '../../web/transport/room-ws-client.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SHA_ROM = 'a'.repeat(64);
const SHA_CORE = 'b'.repeat(64);

function makeRoomView(attemptId: number, delay: number): RoomView {
  return {
    roomId: 'UI0001',
    roomVersion: attemptId + 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p1',
    matchHostSlot: 0,
    attemptId,
    delay,
    gameId: 'ssb64',
    romSha256: SHA_ROM,
    sessionSaveHash: null,
    seats: [
      {
        slot: 0,
        pid: 'p1',
        name: 'Alice',
        seatGeneration: 1,
        connected: true,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: true,
        sealedAtFrame: null,
      },
      {
        slot: 1,
        pid: 'p2',
        name: 'Bob',
        seatGeneration: 1,
        connected: true,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: true,
        sealedAtFrame: null,
      },
      {
        slot: 2,
        pid: null,
        name: null,
        seatGeneration: 0,
        connected: false,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
        sealedAtFrame: null,
      },
      {
        slot: 3,
        pid: null,
        name: null,
        seatGeneration: 0,
        connected: false,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
        sealedAtFrame: null,
      },
    ],
    spectatorCount: 2,
    state: 'playing',
  };
}

class FakeButton implements ButtonTarget {
  textContent: string | null = '';
  disabled = false;
  readonly attrs = new Map<string, string>();
  private readonly handlers = new Set<() => void>();

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  addEventListener(_type: 'click', listener: () => void): void {
    this.handlers.add(listener);
  }

  removeEventListener(_type: 'click', listener: () => void): void {
    this.handlers.delete(listener);
  }

  click(): void {
    if (this.disabled) return;
    for (const h of this.handlers) h();
  }
}

describe('PlayUiViewModel & strict-CSP DOM binding (D14 non-blocking desync + manual resync)', () => {
  it('renders seats/delay, shows non-blocking desync banner, and triggers opt-in manual resync only on click', () => {
    const net = new LocalFakeNetwork(1, { baseLatencyFrames: 0, jitterFrames: 0, lossRate: 0 });
    const peer0 = net.createPeer(0);
    const peer1 = net.createPeer(1);
    const sentControls: ControlMessage[] = [];
    peer1.onControl((_slot, msg) => sentControls.push(msg));

    const sentWs: string[] = [];
    const wsClient = new RoomWsClient({
      url: 'wss://example.test/api/v2/rooms/UI0001/ws',
      pid: 'p1',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2'],
      createWebSocket: (): MinimalWebSocket => ({
        readyState: 1,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (data) => {
          sentWs.push(data);
        },
        close: () => {},
      }),
      scheduleReconnect: () => {},
      onRoomView: () => {},
    });
    wsClient.connect();

    const controller = new PlaySessionController({
      localPid: 'p1',
      wsClient,
      transport: peer0,
      inputSab: createInputSab(),
      audioSab: createAudioRingSab(1024),
    });

    let mutedState = false;
    let flushCalls = 0;
    let resumedFrame: number | null = null;

    const vm = new PlayUiViewModel({
      controller,
      onAudioMuteChange: (muted) => {
        mutedState = muted;
      },
      onAudioFlush: () => {
        flushCalls += 1;
      },
      onResumeSavedMatch: (meta) => {
        resumedFrame = meta.frame;
      },
    });

    const renderedSeats: string[] = [];
    const manualResyncBtn = new FakeButton();
    const desyncDismissBtn = new FakeButton();
    const matchSaveResumeBtn = new FakeButton();
    const matchSaveDiscardBtn = new FakeButton();
    const audioMuteBtn = new FakeButton();
    const audioFlushBtn = new FakeButton();
    const leaveBtn = new FakeButton();

    const dom: PlayUiDomElements = {
      roomId: { textContent: '' },
      phase: { textContent: '' },
      mode: { textContent: '' },
      delayReadout: { textContent: '' },
      attemptId: { textContent: '' },
      spectatorCount: { textContent: '' },
      statusLine: { textContent: '' },
      desyncBanner: { hidden: true },
      desyncDetail: { textContent: '' },
      manualResyncBtn,
      desyncDismissBtn,
      matchSaveBanner: { hidden: true },
      matchSaveDetail: { textContent: '' },
      matchSaveResumeBtn,
      matchSaveDiscardBtn,
      audioMuteBtn,
      audioFlushBtn,
      leaveBtn,
      seatsList: {
        replaceChildren(...nodes: ReadonlyArray<TextTarget>) {
          renderedSeats.length = 0;
          for (const n of nodes) renderedSeats.push(n.textContent ?? '');
        },
      },
      createSeatItem: (label: string) => ({ textContent: label }),
    };

    const unbind = bindPlayUiDom(vm, dom);

    vm.applyRoomView(makeRoomView(1, 3));
    assert.equal(dom.roomId.textContent, 'UI0001');
    assert.equal(dom.phase.textContent, 'playing');
    assert.equal(dom.delayReadout.textContent, '3f');
    assert.equal(dom.spectatorCount.textContent, '2');
    assert.equal(renderedSeats.length, 4);
    assert.ok(renderedSeats[0]?.includes('Alice'));
    assert.ok(renderedSeats[1]?.includes('Bob'));
    assert.equal(dom.desyncBanner.hidden, true);

    // Stale attempt desync notice stays hidden
    vm.applyDesyncNotice({
      attemptId: 99,
      frame: 400,
      localRdramHash: 0x1111,
      remoteRdramHash: 0x2222,
      remoteSlot: 1,
    });
    assert.equal(dom.desyncBanner.hidden, true);

    // Active attempt desync notice shows non-blocking banner with ZERO auto-resync
    vm.applyDesyncNotice({
      attemptId: 1,
      frame: 420,
      localRdramHash: 0x1111,
      remoteRdramHash: 0x2222,
      remoteSlot: 1,
    });
    net.stepNetwork();
    assert.equal(dom.desyncBanner.hidden, false);
    assert.ok(dom.desyncDetail.textContent?.includes('Frame 420'));
    assert.equal(sentControls.length, 0);

    // Explicit click on "Request Manual Resync" sends control message
    manualResyncBtn.click();
    net.stepNetwork();
    assert.equal(sentControls.length, 1);
    assert.equal(sentControls[0]?.type, 'manual-resync-request');
    assert.equal(vm.getState().manualResyncRequestsSent, 1);

    // Audio mute & flush buttons
    audioMuteBtn.click();
    assert.equal(mutedState, true);
    assert.equal(audioMuteBtn.attrs.get('aria-pressed'), 'true');
    audioFlushBtn.click();
    assert.equal(flushCalls, 1);

    // 2-minute match-save resume prompt
    vm.setSavedMatchPrompt({
      roomId: 'UI0001',
      matchId: 'match-ui-1',
      attemptId: 1,
      mode: 'rollback',
      delay: 3,
      frame: 512,
      romSha256: SHA_ROM,
      coreBuildId: SHA_CORE,
      sessionSaveHash: null,
      capturedAtMs: Date.now(),
      byteLength: 1024,
    });
    assert.equal(dom.matchSaveBanner.hidden, false);
    matchSaveResumeBtn.click();
    assert.equal(resumedFrame, 512);
    assert.equal(dom.matchSaveBanner.hidden, true);

    // Attempt boundary clears desync banner
    vm.applyRoomView(makeRoomView(2, 2));
    assert.equal(dom.desyncBanner.hidden, true);
    assert.equal(dom.delayReadout.textContent, '2f');

    // Host endAttempt sends { type: 'end-attempt', attemptId } over WS
    assert.equal(controller.endAttempt(2), true);
    assert.ok(sentWs.some((raw) => raw === JSON.stringify({ type: 'end-attempt', attemptId: 2 })));

    // Clicking Leave Room sends explicit { type: 'leave' } before closing socket
    leaveBtn.click();
    assert.ok(sentWs.some((raw) => raw.includes('"type":"leave"')));

    unbind();
    controller.close();
  });

  it('RoomWsClient.leaveAndAwaitAck resolves on { type: "left" }, socket close, or deadline and returns null when closed', async () => {
    const sockets: Array<MinimalWebSocket & { closeCalls: number; sent: string[] }> = [];
    const makeWs = (): MinimalWebSocket => {
      const sent: string[] = [];
      const ws: MinimalWebSocket & { closeCalls: number; sent: string[] } = {
        readyState: 1,
        closeCalls: 0,
        sent,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
          this.sent.push(data);
        },
        close() {
          this.closeCalls += 1;
          this.readyState = 3;
        },
      };
      sockets.push(ws);
      return ws;
    };

    const mkClient = () =>
      new RoomWsClient({
        url: 'wss://example.test/room',
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
        createWebSocket: makeWs,
        scheduleReconnect: () => {},
        onRoomView: () => {},
      });

    // Returns null immediately when socket is not open
    const cClosed = mkClient();
    assert.equal(cClosed.leaveAndAwaitAck(50), null);

    // Resolves immediately when server acknowledges { type: 'left' }
    const cAck = mkClient();
    cAck.connect();
    const wsAck = sockets.at(-1)!;
    wsAck.onopen?.();
    const pAck = cAck.leaveAndAwaitAck(5_000);
    assert.ok(pAck !== null);
    assert.equal(wsAck.closeCalls, 0);
    wsAck.onmessage?.({ data: JSON.stringify({ type: 'left', ignoredStale: false }) });
    await pAck;
    assert.equal(wsAck.closeCalls, 1);

    // Resolves on socket close before deadline
    const cClose = mkClient();
    cClose.connect();
    const wsClose = sockets.at(-1)!;
    const pClose = cClose.leaveAndAwaitAck(5_000);
    assert.ok(pClose !== null);
    wsClose.onclose?.({ code: 1006, reason: 'dropped' });
    await pClose;

    // Resolves on bounded deadline without hanging
    const cTimeout = mkClient();
    cTimeout.connect();
    const pTimeout = cTimeout.leaveAndAwaitAck(15);
    assert.ok(pTimeout !== null);
    await pTimeout;
  });

  it('enforces strict CSP and zero Encore queue/chat markup in play-v2.html and lobby-v2.html', () => {
    for (const relPath of ['web/play/play-v2.html', 'web/lobby/lobby-v2.html']) {
      const html = readFileSync(resolve(ROOT, relPath), 'utf8');
      assert.equal(/\sstyle\s*=/i.test(html), false, `${relPath} must not contain inline style attributes`);
      assert.equal(/<style\b/i.test(html), false, `${relPath} must not contain inline <style> tags`);
      assert.equal(/\son[a-z]+\s*=/i.test(html), false, `${relPath} must not contain inline event handlers`);
      assert.equal(
        /<script(?![^>]*\bsrc=)[^>]*>/i.test(html),
        false,
        `${relPath} must not contain inline <script> blocks`,
      );
      assert.equal(/encore|fifo|chat-input|room-chat/i.test(html), false, `${relPath} must not include Encore UI`);
    }
  });
});

/** True when the stylesheet has a rule that makes `[hidden]` win over author `display` declarations. */
function cssForcesHiddenAttribute(css: string): boolean {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const rule of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (rule[1] ?? '').split(',').map((sel) => sel.trim());
    const body = rule[2] ?? '';
    if (selectors.includes('[hidden]') && /display\s*:\s*none\s*!important/.test(body)) return true;
  }
  return false;
}

describe('play-v2 page shell (hidden banners, persistent stage, absolute asset URLs)', () => {
  it('keeps [hidden] banners hidden even though .v2-notice sets display (live-site banner bug)', () => {
    const html = readFileSync(resolve(ROOT, 'web/play/play-v2.html'), 'utf8');
    const css = readFileSync(resolve(ROOT, 'web/play/play-v2.css'), 'utf8');
    for (const id of [PLAY_IDS.desyncBanner, PLAY_IDS.matchSaveBanner]) {
      const tag = new RegExp(`<div[^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? '';
      assert.match(tag, /class="[^"]*\bv2-notice\b/, `${id} uses .v2-notice`);
      assert.match(tag, /\bhidden\b/, `${id} starts hidden`);
    }
    assert.match(
      css,
      /\.v2-notice\s*\{[^}]*display\s*:\s*flex/,
      'precondition: .v2-notice sets display, which beats the UA [hidden] rule',
    );
    assert.equal(cssForcesHiddenAttribute(css), true, 'play-v2.css must force [hidden] to display:none !important');

    // Negative control: the pre-fix stylesheet (no [hidden] override) is detected as broken.
    const buggy = '.v2-notice { display: flex; }\n.v2-overlay[hidden] { display: none; }';
    assert.equal(cssForcesHiddenAttribute(buggy), false);
    assert.equal(
      cssForcesHiddenAttribute('[hidden] { display: none; }'),
      false,
      'without !important a class selector still wins',
    );
  });

  it('wraps the game canvas in a persistent stage container (the canvas is replaced on every boot)', () => {
    const html = readFileSync(resolve(ROOT, 'web/play/play-v2.html'), 'utf8');
    assert.match(
      html,
      new RegExp(
        `<div id="${PLAY_IDS.stage}"[^>]*>\\s*<canvas id="${PLAY_IDS.playCanvas}"[^>]*><\\/canvas>\\s*<\\/div>`,
      ),
    );
    assert.match(readFileSync(resolve(ROOT, 'web/play/play-v2.css'), 'utf8'), /\.v2-stage\s*\{/);
  });

  it('references only absolute asset URLs that exist in the staged Worker Assets layout (lobby is served at "/")', () => {
    const buildScript = readFileSync(resolve(ROOT, 'scripts/build-web.mjs'), 'utf8');
    for (const relPath of ['web/play/play-v2.html', 'web/lobby/lobby-v2.html']) {
      const html = readFileSync(resolve(ROOT, relPath), 'utf8');
      const urls = [...html.matchAll(/\b(?:href|src)="([^"]*)"/g)].map((m) => m[1] ?? '');
      assert.ok(urls.length > 0, `${relPath} has asset URLs`);
      for (const url of urls) {
        if (url.startsWith('#') || /^https?:\/\//.test(url)) continue;
        if (url === '/privacy') {
          assert.ok(existsSync(resolve(ROOT, 'web/privacy.html')), `${relPath}: /privacy target must exist`);
          continue;
        }
        assert.ok(
          url.startsWith('/'),
          `${relPath}: "${url}" must be absolute (the Worker serves the lobby at "/", so relative URLs 404)`,
        );
        const path = url.split(/[?#]/)[0] ?? '';
        const staged = path.slice(1);
        if (path.startsWith('/static/dist/')) {
          const entry = /^\/static\/dist\/([^/]+)\.js$/.exec(path)?.[1] ?? '';
          assert.ok(buildScript.includes(`'${entry}'`), `${relPath}: ${path} must be a V2_ESM_ENTRIES bundle`);
        } else if (path.startsWith('/static/')) {
          assert.ok(existsSync(resolve(ROOT, 'web', staged)), `${relPath}: ${path} must exist under web/static/`);
          const top = staged.split('/')[1] ?? '';
          assert.ok(buildScript.includes(`'${top}'`), `${relPath}: build-web.mjs must stage static/${top}`);
        } else {
          assert.ok(existsSync(resolve(ROOT, 'web', staged)), `${relPath}: ${path} must exist in the sources`);
          assert.ok(buildScript.includes(`'${staged}'`), `${relPath}: build-web.mjs must stage ${staged}`);
        }
      }
    }
  });
});

describe('LobbyClient (GET /list + POST /api/v2/rooms Phase 2 v1/v2 coexistence)', () => {
  it('fetches room list from GET /list, allocates v2 rooms via POST /api/v2/rooms, and routes v1 directly', async () => {
    const requests: Array<{ readonly url: string; readonly method: string; readonly body: string | null }> = [];

    const client = new LobbyClient({
      baseUrl: 'https://play.example.test',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? init.body : null;
        requests.push({ url, method, body });

        if (url.endsWith('/list') && method === 'GET') {
          return new Response(
            JSON.stringify([
              {
                room_name: 'SSB64 Friday',
                room_code: 'FRI64',
                game_id: 'ssb64',
                host_name: 'Alice',
                player_count: 2,
                max_players: 4,
                status: 'playing',
                has_password: false,
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url.endsWith('/api/v2/rooms') && method === 'POST' && body) {
          const parsed = JSON.parse(body);
          assert.equal('hostName' in parsed, false, 'Worker CreateRoomBodySchema rejects hostName');
          assert.equal('engineVersion' in parsed, false, 'Worker CreateRoomBodySchema rejects engineVersion');
          const view = { ...makeRoomView(0, 2), roomId: 'V2ROOM', roomVersion: 1, state: 'lobby' as const };
          return new Response(
            JSON.stringify({
              roomId: 'V2ROOM',
              roomVersion: 1,
              view,
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        }

        return new Response('not found', { status: 404 });
      },
    });

    const rooms = await client.listRooms();
    assert.equal(rooms.length, 1);
    assert.equal(rooms[0]?.room_code, 'FRI64');

    const createdV2 = await client.createRoom(
      {
        roomName: 'V2 Rollback Arena',
        hostName: 'Alice',
        mode: 'rollback',
        engineVersion: 'v2',
        listed: true,
        captureAllowed: false,
      },
      'p-alice-1',
    );
    assert.equal(createdV2.roomId, 'V2ROOM');
    assert.equal(createdV2.engineVersion, 'v2');
    assert.equal(createdV2.roomVersion, 1);
    assert.equal(createdV2.resolvedPlayUrl, '/play/play-v2.html?room=V2ROOM&name=Alice&pid=p-alice-1');

    const createdV1 = await client.createRoom(
      {
        roomName: 'Legacy Coexistence Room',
        hostName: 'Bob',
        mode: 'rollback',
        engineVersion: 'v1',
        listed: true,
        captureAllowed: false,
      },
      'p-bob-2',
    );
    assert.match(createdV1.roomId, /^[A-Z2-9]{6}$/);
    assert.equal(createdV1.engineVersion, 'v1');
    assert.equal(createdV1.resolvedPlayUrl, `/play.html?room=${createdV1.roomId}&name=Bob&pid=p-bob-2`);

    assert.equal(resolvePlayUrl('ABC123', 'v2'), '/play/play-v2.html?room=ABC123');
    assert.equal(resolvePlayUrl('ABC123', 'v1'), '/play.html?room=ABC123');
    assert.equal(resolveJoinUrl('FRI64'), '/join?room=FRI64');
    // Only GET /list + POST /api/v2/rooms (v1 does not allocate a v2 RoomDO)
    assert.equal(requests.length, 2);
  });
});

it('PR 4A: #v2-desync-banner in #play-notices, onDesyncBanner guard, onManualResyncClick & stream mute/volume', async () => {
  const [z, rd] = [() => {}, (f: string) => readFileSync(resolve(ROOT, f), 'utf8')];
  const [h, c, ix] = [rd('web/play/play-v2.html'), rd('web/play/play-v2.css'), rd('web/play/index.ts')];
  const i0 = [PLAY_IDS.playNotices, PLAY_IDS.desyncBanner];
  const p = [...i0, PLAY_IDS.floatingNotices, PLAY_IDS.matchSaveBanner].map((id) => h.indexOf(`<div id="${id}"`));
  assert.ok(p[0]! > 0 && p[1]! > p[0]! && p[2]! > p[1]! && p[3]! > 0 && p[1]! > p[3]!);
  assert.match(c, /#play-notices\s*>\s*\.v2-notice\s*\{[^}]*pointer-events\s*:\s*auto/);
  assert.equal(ix.match(/onAudioMuteChange:[\s\S]*?onAudioFlush:/)?.[0].includes('audioRing.flush'), false);
  const mws = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send: z, close: z };
  const b1 = { url: 'wss://e.test/ws', pid: 'p1', name: 'A', role: 'player' as const, sfuOnlyPreferred: false };
  const b2 = { capabilities: new Array<string>(), createWebSocket: () => mws, scheduleReconnect: z, onRoomView: z };
  const wsClient = new RoomWsClient({ ...b1, ...b2 });
  let [vm, clicks, chg]: [PlayUiViewModel | null, number, number] = [null, 0, 0];
  const transport = new LocalFakeNetwork(2, { baseLatencyFrames: 0, jitterFrames: 0, lossRate: 0 }).createPeer(0);
  const c0 = { localPid: 'p1', wsClient, transport, inputSab: createInputSab(), audioSab: createAudioRingSab(1024) };
  const ctrl = new PlaySessionController({ ...c0, callbacks: { onDesyncBanner: (d) => vm?.applyDesyncNotice(d) } });
  vm = new PlayUiViewModel({ controller: ctrl, onManualResyncClick: () => void (clicks += 1) });
  const unsub = vm.subscribe(() => void (chg += 1));
  const n = (f: number) => ({ attemptId: 1, frame: f, localRdramHash: 1, remoteRdramHash: 2, remoteSlot: 1 });
  const ck = () => [vm!.getState().desyncBannerVisible, vm!.getState().desyncNotice?.frame, chg];
  void [wsClient.connect(), vm.applyRoomView(makeRoomView(1, 2)), (chg = 0), ctrl.handleDesyncNotice(n(300))];
  assert.deepEqual(ck(), [true, 300, 1]);
  assert.deepEqual((vm.applyDesyncNotice(n(310)), ck()), [true, 310, 2]);
  assert.deepEqual([vm.clickManualResync(), clicks, unsub(), ctrl.close()], [true, 1, undefined, undefined]);
  type O = Parameters<typeof mountStreamingRuntime>[0];
  type El = NonNullable<ReturnType<O['doc']['getElementById']>>;
  const [mEl, docT] = [new Array<El & { muted: boolean; volume: number }>(), new EventTarget()];
  const rH = new Set<Parameters<NonNullable<O['sfu']['onRemoteMedia']>>[0]>();
  const el0 = { id: '', hidden: false, parentNode: null, remove: z, addEventListener: z, removeEventListener: z };
  const mkEl = (id = ''): El => ({ ...el0, id, appendChild: (c) => c, removeChild: (c) => c });
  const [stage, pl] = [mkEl(PLAY_IDS.stage), () => Promise.reject(new Error('bp'))];
  const m0 = { ...mkEl(), autoplay: false, muted: false, paused: false, volume: 1, srcObject: null, play: pl };
  const ce = (t: string) => (t !== 'video' && t !== 'audio' ? mkEl() : (mEl.push({ ...m0 }), mEl.at(-1)!));
  const getEl = (id: string) => (id === PLAY_IDS.stage ? stage : mkEl(id));
  const doc: O['doc'] = Object.assign(docT, { getElementById: getEl, createElement: ce });
  const s0 = { sendInputs: z, isConnected: () => true, subscribeRemoteMedia: async () => true };
  const sfu: O['sfu'] = { ...s0, onRemoteMedia: (h) => (rH.add(h), () => void rH.delete(h)) };
  const rt0 = { doc, stage, inputSab: createInputSab(), sfu, getLocalSlot: () => null };
  const mkRt = () =>
    mountStreamingRuntime({ ...rt0, getSourceCanvas: () => null, getAudioTrack: () => null, onStatus: z });
  const rt = mkRt();
  const prep = (r: typeof rt) =>
    void [r.syncRoomView({ ...makeRoomView(1, 2), mode: 'streaming' }), r.handleTransportState('connected')];
  const tk = (k: 'video' | 'audio') => ({ kind: k, readyState: 'live', enabled: true, stop: z }) as const;
  const [vt, at] = [tk('video'), tk('audio')];
  const st = { getTracks: () => [vt, at], getVideoTracks: () => [vt], getAudioTracks: () => [at] };
  const [emit, tick] = [
    () => rH.forEach((h) => h({ slot: 0, sessionId: 'p1', track: vt, stream: st })),
    () => new Promise<void>((r) => setImmediate(r)),
  ];
  const [v, v0] = [(prep(rt), emit(), await tick(), mEl[0]!), (x: number) => (rt.setMediaVolume(x), mEl[0]!.volume)];
  assert.deepEqual([v0(0.35), v0(2), v0(-1)], [0.35, 1, 0]);
  assert.equal((rt.setMediaMuted(true), docT.dispatchEvent(new Event('pointerdown')), v.muted), true);
  void [rt.setMediaVolume(0.45), emit()];
  assert.deepEqual([v.muted, v.volume, (rt.setMediaMuted(false), v.muted), rt.dispose()], [true, 0.45, false, void 0]);
  const rt2 = ((mEl.length = 0), mkRt());
  void [rt2.setMediaMuted(true), prep(rt2), emit(), await tick(), docT.dispatchEvent(new Event('pointerdown'))];
  assert.deepEqual([mEl[0]!.muted, rt2.dispose()], [true, void 0]);
});
