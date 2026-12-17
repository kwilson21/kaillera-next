import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { createGamepadManager, type GamepadStorageLike } from '../../web/input/gamepad-manager.ts';
import { createInputSab, InputSabReader } from '../../web/input/input-sab.ts';
import { createStickDeadband } from '../../web/input/stick-deadband.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { bindLiveInputControls, N64_BTN_A, N64_BTN_Z } from '../../web/play/controls.ts';
import { startCapturePolicy } from '../../web/play/diagnostics-capture.ts';
import { createDiagnosticsMonitor } from '../../web/play/diagnostics-v2.ts';
import {
  listCachedRoms,
  sha256RomBytes,
  type RomDbLike,
  type RomIdbStore,
  type RomIdbTx,
} from '../../web/play/rom-library.ts';
import {
  LEGACY_V1_MIGRATION_DONE_KEY,
  resetLegacyMigrationState,
  type LegacyCursorValue,
  type MigrationDbLike,
  type MigrationStorageLike,
} from '../../web/play/rom-library-migration.ts';
import { extractRomFromZip, extractRomFromZipAsync } from '../../web/play/rom-zip.ts';
import { mountStreamingRuntime } from '../../web/play/streaming-runtime.ts';
import {
  addVideoBitrateCapSdp,
  preferVideoCodecsSdp,
  tuneVideoOfferSdp,
  tuneVideoSenderParameters,
  VIDEO_BITRATE_CAP_KBPS,
  VIDEO_MAX_BITRATE_BPS,
  VIDEO_MAX_FRAMERATE,
} from '../../web/streaming/video-tuning.ts';
import { CfRealtimeAdapter } from '../../web/transport/cf-realtime-adapter.ts';
import {
  createDefaultPeerConnection,
  type BrowserRtcPeerConnectionLike,
} from '../../web/transport/cf-realtime-channels.ts';
import { applyLowLatencyReceiver, sampleCfStatsRttMs } from '../../web/transport/cf-realtime-media.ts';
import { DeferredSfuTransport } from '../../web/transport/deferred-sfu-transport.ts';
import {
  DirectPeerAdapter,
  type DirectDataChannelLike,
  type DirectPeerConnectionLike,
} from '../../web/transport/direct-peer-adapter.ts';
import { RoomTransportCoordinator, type CoordinatedSfu } from '../../web/transport/room-transport-coordinator.ts';
import type { SfuMediaSenderLike, SfuRtpSendParameters } from '../../web/transport/sfu-adapter.ts';
import { VgpModel } from '../../web/ui/virtual-gamepad/vgp-model.ts';
import { mountVgpView } from '../../web/ui/virtual-gamepad/vgp-view.ts';
import { EngineDriver, type CoreBridge, type DriverHost } from '../../web/workers/engine-driver.ts';
import { PEER_PHANTOM_MS, PhantomPeerTracker } from '../../web/workers/gap-repair.ts';

test('stick deadband filters +-2 jitter, allows settle after 4 frames, passes 3-unit jump, and resets cleanly', () => {
  const filter = createStickDeadband();
  assert.equal(filter({ buttons: 0, lx: 53, ly: 0, cx: 0, cy: 0 }).lx, 53);
  assert.equal(filter({ buttons: 0, lx: 55, ly: 0, cx: 0, cy: 0 }).lx, 53);
  assert.equal(filter({ buttons: 0, lx: 53, ly: 0, cx: 0, cy: 0 }).lx, 53);
  assert.equal(filter({ buttons: 0, lx: 55, ly: 0, cx: 0, cy: 0 }).lx, 53);
  assert.equal(filter({ buttons: 0, lx: 55, ly: 0, cx: 0, cy: 0 }).lx, 53);
  assert.equal(filter({ buttons: 0, lx: 55, ly: 0, cx: 0, cy: 0 }).lx, 53);
  // 4th consecutive read settles to 55
  assert.equal(filter({ buttons: 0, lx: 55, ly: 0, cx: 0, cy: 0 }).lx, 55);
  // +3 jump (beyond default band=2) passes immediately without waiting 4 frames
  assert.equal(filter({ buttons: 0, lx: 58, ly: 0, cx: 0, cy: 0 }).lx, 58);
  assert.equal(filter({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 }).lx, 0);

  assert.equal(filter({ buttons: 0, lx: 60, ly: 0, cx: 0, cy: 0 }).lx, 60);
  filter.reset();
  assert.equal(filter({ buttons: 0, lx: 60, ly: 0, cx: 0, cy: 0 }).lx, 60);
});

test('controls capture-phase keyboard listeners and non-owning gamepadManager lifecycle', () => {
  const addCalls: Array<{ type: string; capture: boolean }> = [];
  const remCalls: Array<{ type: string; capture: boolean }> = [];
  const docTarget = new EventTarget();
  // SAFETY: minimal Document stub capturing add/removeEventListener capture flags for controls unit test.
  const bareDoc = Object.assign(Object.create(null) satisfies object as Document, {
    hidden: false,
    activeElement: null,
    hasFocus: () => true,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (
      type: string,
      fn: EventListenerOrEventListenerObject,
      opts?: boolean | AddEventListenerOptions,
    ) => {
      addCalls.push({ type, capture: opts === true || (typeof opts === 'object' && Boolean(opts?.capture)) });
      docTarget.addEventListener(type, fn, opts);
    },
    removeEventListener: (
      type: string,
      fn: EventListenerOrEventListenerObject,
      opts?: boolean | EventListenerOptions,
    ) => {
      remCalls.push({ type, capture: opts === true || (typeof opts === 'object' && Boolean(opts?.capture)) });
      docTarget.removeEventListener(type, fn, opts);
    },
  });

  let stopCount = 0;
  let unlistenCount = 0;
  const noop = () => {};
  const store = new Map<string, string>();
  const storage: GamepadStorageLike = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => void store.set(k, v),
    removeItem: (k) => void store.delete(k),
  };
  const pad = {
    id: 'pad-shared',
    mapping: 'standard',
    connected: true,
    buttons: [{ pressed: true }],
    axes: [0, 0],
  };
  const gm = createGamepadManager({
    getGamepads: () => [pad],
    storage,
    getRomHash: () => null,
    now: () => 0,
    listen: noop,
    unlisten: () => void (unlistenCount += 1),
    every: () => () => void (stopCount += 1),
    warn: noop,
  });
  gm.start({ playerSlot: 0 });

  const sab = createInputSab();
  const reader = new InputSabReader(sab);
  const binding = bindLiveInputControls(sab, bareDoc, {
    storage,
    gamepadManager: gm,
    ownsGamepadLifecycle: false,
    getLocalSlot: () => 0,
  });
  binding.setTouchButton(0, false);
  assert.ok(addCalls.some((c) => c.type === 'keydown' && c.capture));
  assert.ok(addCalls.some((c) => c.type === 'keyup' && c.capture));
  assert.equal((reader.readLatest().buttons & N64_BTN_A) !== 0, true);

  binding.dispose();
  assert.ok(remCalls.some((c) => c.type === 'keydown' && c.capture));
  assert.ok(remCalls.some((c) => c.type === 'keyup' && c.capture));
  assert.equal(stopCount, 0);
  assert.equal(unlistenCount, 0);
  assert.ok(gm.getDetected().length === 1);
  gm.stop();
  assert.equal(unlistenCount, 1);
});

test('VGP view populates button geometry cache on touchstart, reuses across taps, and invalidates on fullscreenchange', () => {
  interface FakeDomNode extends EventTarget {
    id: string;
    className: string;
    hidden: boolean;
    disabled: boolean;
    textContent: string | null;
    tagName: string;
    classList: {
      toggle: (cls: string, force?: boolean) => boolean;
      add: (...cls: string[]) => void;
      remove: (...cls: string[]) => void;
      contains: (cls: string) => boolean;
    };
    attrs: Map<string, string>;
    children: FakeDomNode[];
    parentNode: FakeDomNode | null;
    appendChild: (c: FakeDomNode) => FakeDomNode;
    append: (...cs: FakeDomNode[]) => void;
    removeChild: (c: FakeDomNode) => FakeDomNode;
    remove: () => void;
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    removeAttribute: (k: string) => void;
    getBoundingClientRect: () => DOMRect;
  }

  let rectReads = 0;
  let rectLeft = 300;
  const createdNodes: FakeDomNode[] = [];
  const makeNode = (tagName: string): FakeDomNode => {
    const cls = new Set<string>();
    const attrs = new Map<string, string>();
    const children: FakeDomNode[] = [];
    const parentNode: FakeDomNode | null = null;
    const node: FakeDomNode = Object.assign(new EventTarget(), {
      id: '',
      className: '',
      hidden: false,
      disabled: false,
      textContent: '',
      tagName,
      classList: {
        toggle: (c: string, f?: boolean) =>
          f === undefined
            ? cls.has(c)
              ? (cls.delete(c), false)
              : (cls.add(c), true)
            : (f ? cls.add(c) : cls.delete(c), f),
        add: (...cs: string[]) => void cs.forEach((c) => cls.add(c)),
        remove: (...cs: string[]) => void cs.forEach((c) => cls.delete(c)),
        contains: (c: string) => cls.has(c),
      },
      attrs,
      children,
      parentNode,
      appendChild: (c: FakeDomNode) => {
        c.parentNode = node;
        children.push(c);
        return c;
      },
      append: (...cs: FakeDomNode[]) => cs.forEach((c) => node.appendChild(c)),
      removeChild: (c: FakeDomNode) => {
        c.parentNode = null;
        return c;
      },
      remove: () => {},
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v);
      },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => {
        attrs.delete(k);
      },
      getBoundingClientRect: () => {
        rectReads += 1;
        const left = node.className.includes('stick') ? 20 : rectLeft;
        // SAFETY: structural DOMRect stub supplying box coordinates for VGP geometry tests.
        return {
          left,
          top: 200,
          right: left + 60,
          bottom: 260,
          width: 60,
          height: 60,
          x: left,
          y: 200,
          toJSON: () => ({}),
        } as DOMRect;
      },
    });
    createdNodes.push(node);
    return node;
  };
  const body = makeNode('body');
  // SAFETY: minimal Document stub for mountVgpView in unit test.
  const doc = Object.assign(Object.assign(new EventTarget(), Object.create(null)) satisfies object as Document, {
    hidden: false,
    body,
    documentElement: body,
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
  });
  const model = new VgpModel({ storage: null, hasCoarsePointer: true, maxTouchPoints: 5 });
  model.setVisibilityMode('show');
  let lastButtons = 0;
  const view = mountVgpView({
    doc,
    model,
    getComputedStyle: () => ({ borderTopLeftRadius: '12px' }),
    getOrientation: () => 'landscape',
    sink: {
      setTouchButton: (mask, pressed) => {
        lastButtons = pressed ? lastButtons | mask : lastButtons & ~mask;
      },
      setTouchStick: () => {},
      clearLatches: () => {},
    },
  });

  rectReads = 0;
  const aBtn = createdNodes.find((el) => el.getAttribute('data-idx') === '0');
  assert.ok(aBtn);
  rectLeft = 420;
  const touchEv = Object.assign(new Event('touchstart'), {
    changedTouches: { 0: { identifier: 1, clientX: 440, clientY: 220, target: aBtn }, length: 1 },
    preventDefault: () => {},
  });
  view.root.dispatchEvent(touchEv);
  assert.ok(rectReads > 0, 'initial touchstart populates button geometry cache');
  assert.equal(lastButtons & N64_BTN_Z || lastButtons > 0, true);
  rectReads = 0;
  view.root.dispatchEvent(touchEv);
  assert.equal(rectReads, 0, 'repeated touchstart reuses cached button geometry');
  doc.dispatchEvent(new Event('fullscreenchange'));
  view.root.dispatchEvent(touchEv);
  assert.ok(rectReads > 0, 'fullscreenchange invalidates button geometry cache');
  view.dispose();
});

test('video-tuning prefers H264>VP9>VP8 with RTX pairs, adds idempotent b=AS:3000, and tunes sender', async () => {
  const sampleSdp = [
    'v=0',
    'o=- 1 1 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98 99 102 103',
    'c=IN IP4 0.0.0.0',
    'b=AS:1000',
    'a=rtpmap:96 VP8/90000',
    'a=rtpmap:97 rtx/90000',
    'a=fmtp:97 apt=96',
    'a=rtpmap:98 VP9/90000',
    'a=rtpmap:99 rtx/90000',
    'a=fmtp:99 apt=98',
    'a=rtpmap:102 H264/90000',
    'a=rtpmap:103 rtx/90000',
    'a=fmtp:103 apt=102',
  ].join('\r\n');

  const reordered = preferVideoCodecsSdp(sampleSdp);
  assert.ok(reordered.includes('m=video 9 UDP/TLS/RTP/SAVPF 102 103 98 99 96 97\r\n'));

  const cappedOnce = addVideoBitrateCapSdp(reordered);
  assert.ok(cappedOnce.includes(`c=IN IP4 0.0.0.0\r\nb=AS:${VIDEO_BITRATE_CAP_KBPS}\r\n`));
  const cappedTwice = tuneVideoOfferSdp(cappedOnce);
  assert.equal(cappedTwice.match(/^b=AS:/gm)?.length, 1);

  let applied: SfuRtpSendParameters | null = null;
  const sender: SfuMediaSenderLike = {
    track: { kind: 'video', readyState: 'live', enabled: true, stop: () => {} },
    replaceTrack: async () => {},
    getParameters: () => ({ encodings: [{}] }),
    setParameters: async (p) => void (applied = p),
  };
  assert.equal(await tuneVideoSenderParameters(sender, 1.5), true);
  assert.equal(applied!.degradationPreference, 'maintain-framerate');
  assert.equal(applied!.encodings![0]!.maxBitrate, VIDEO_MAX_BITRATE_BPS);
  assert.equal(applied!.encodings![0]!.maxFramerate, VIDEO_MAX_FRAMERATE);
  assert.equal(applied!.encodings![0]!.networkPriority, 'high');
  assert.equal(applied!.encodings![0]!.scaleResolutionDownBy, 1.5);

  const rx = { playoutDelayHint: 9, jitterBufferTarget: 9 };
  applyLowLatencyReceiver(rx);
  assert.deepEqual(rx, { playoutDelayHint: 0, jitterBufferTarget: 0 });
});

test('streaming-runtime dispatches guest input immediately on input events', async () => {
  const noop = () => {};
  const docTarget = new EventTarget();
  type StreamOpts = Parameters<typeof mountStreamingRuntime>[0];
  type ViewerEl = NonNullable<ReturnType<StreamOpts['doc']['getElementById']>>;
  const el0 = {
    id: '',
    hidden: false,
    parentNode: null,
    remove: noop,
    addEventListener: noop,
    removeEventListener: noop,
  };
  const mkEl = (id = ''): ViewerEl => ({ ...el0, id, appendChild: (c) => c, removeChild: (c) => c });
  const stage = mkEl(PLAY_IDS.stage);
  const doc: StreamOpts['doc'] = Object.assign(docTarget, {
    getElementById: (id: string) => mkEl(id),
    createElement: (tag: string) => mkEl(tag),
  });
  const sentPackets: number[] = [];
  const sab = createInputSab();
  const rt = mountStreamingRuntime({
    doc,
    stage,
    inputSab: sab,
    getLocalSlot: () => 1,
    getSourceCanvas: () => null,
    getAudioTrack: () => null,
    onStatus: noop,
    sfu: {
      sendInputs: (payload) => void sentPackets.push(payload.byteLength),
      isConnected: () => true,
      subscribeRemoteMedia: async () => true,
      onRemoteMedia: () => noop,
    },
  });
  rt.syncRoomView({
    roomId: 'STRM01',
    roomVersion: 2,
    engineVersion: 'v2',
    mode: 'streaming',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: 1,
    delay: 0,
    gameId: 'ssb64',
    romSha256: 'a'.repeat(64),
    sessionSaveHash: null,
    seats: [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: slot <= 1 ? `p${slot}` : null,
      name: slot <= 1 ? `P${slot}` : null,
      seatGeneration: 1,
      connected: slot <= 1,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: true,
      sealedAtFrame: null,
    })),
    spectatorCount: 0,
    state: 'playing',
  });
  rt.handleTransportState('connected');
  docTarget.dispatchEvent(new Event('keydown'));
  await new Promise<void>((r) => queueMicrotask(r));
  assert.ok(sentPackets.length >= 1, 'guest keydown should immediately dispatch input packet via microtask');
  rt.dispose();
});

test('SFU adapter refreshStatsRtt + RoomTransportCoordinator pollRtt update measured RTT', async () => {
  const sfu = new CfRealtimeAdapter({ localSlot: 0 });
  const deferred = new DeferredSfuTransport();
  assert.equal(await deferred.refreshStatsRtt(), null);

  const mockPcStats: Parameters<typeof sampleCfStatsRttMs>[0] = {
    createDataChannel: () => {
      throw new Error('unused');
    },
    createOffer: async () => ({ type: 'offer' }),
    setLocalDescription: async () => {},
    setRemoteDescription: async () => {},
    getStats: async () => [
      { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.025 },
    ],
    close: () => {},
  };
  assert.equal(await sampleCfStatsRttMs(mockPcStats), 25);

  const coordinatedSfu: CoordinatedSfu = {
    localSlot: sfu.localSlot,
    isConnected: () => true,
    getActivePath: () => sfu.getActivePath(),
    getRttMs: (slot) => sfu.getRttMs(slot),
    getMeasuredRttMs: (slot) => sfu.getMeasuredRttMs(slot),
    sendInputs: (payload, target) => sfu.sendInputs(payload, target),
    sendControl: (msg, target) => sfu.sendControl(msg, target),
    onInputs: (h) => sfu.onInputs(h),
    onControl: (h) => sfu.onControl(h),
    refreshStatsRtt: async () => {
      sfu.updateRttMs(1, 50);
      return 50;
    },
    switchPath: (p) => sfu.switchPath(p),
    close: () => sfu.close(),
  };
  const coordinator = new RoomTransportCoordinator({ sfu: coordinatedSfu });
  assert.equal(await coordinator.pollRtt(), 50);
  assert.equal(coordinator.getMeasuredRttMs(1), 50);
  coordinator.close();
  deferred.close();
});

test('DirectPeerAdapter falls back to ordered DC if unordered creation throws', () => {
  const createdInits: Array<RTCDataChannelInit | undefined> = [];
  const fakeDc: DirectDataChannelLike = {
    label: 'inputs',
    readyState: 'open',
    bufferedAmount: 0,
    binaryType: 'arraybuffer',
    onopen: null,
    onclose: null,
    onmessage: null,
    send: () => {},
    close: () => {},
  };
  const fakePc: DirectPeerConnectionLike = {
    iceConnectionState: 'new',
    onicecandidate: null,
    oniceconnectionstatechange: null,
    ondatachannel: null,
    createDataChannel: (_label, init) => {
      createdInits.push(init);
      if (init?.ordered === false) throw new Error('unordered not supported');
      return fakeDc;
    },
    createOffer: async () => ({ type: 'offer', sdp: 'v=0' }),
    createAnswer: async () => ({ type: 'answer', sdp: 'v=0' }),
    setLocalDescription: async () => {},
    setRemoteDescription: async () => {},
    addIceCandidate: async () => {},
    getStats: async () => new Map(),
    close: () => {},
  };
  let opened = 0;
  const adapter = new DirectPeerAdapter({
    localSlot: 0,
    remoteSlot: 1,
    createPeerConnection: () => fakePc,
    onChannelOpen: () => void (opened += 1),
  });
  adapter.startProbe(1);
  assert.equal(createdInits.length, 2);
  assert.equal(createdInits[0]?.ordered, false);
  assert.equal(createdInits[1]?.ordered, true);
  assert.equal(opened, 1);
  adapter.close();
});

test('PhantomPeerTracker excludes silent peer from GGPO soft throttle after 5s and resets on resume', () => {
  const phantoms = new PhantomPeerTracker();
  phantoms.resetAll(1_000);
  assert.equal(phantoms.isPhantom(1, 1_000 + PEER_PHANTOM_MS - 1), false);
  assert.equal(phantoms.isPhantom(1, 1_000 + PEER_PHANTOM_MS), true);
  phantoms.noteAdvance(1, 1_000 + PEER_PHANTOM_MS);
  assert.equal(phantoms.isPhantom(1, 1_000 + PEER_PHANTOM_MS + 100), false);

  let now = 1_000;
  let steps = 0;
  const bridge: CoreBridge = {
    step: () => {
      steps += 1;
      return 0;
    },
    feed: () => 0,
    rollbacks: () => 0,
    sampleConfirmedHash: () => 0x1234,
  };
  const host: DriverHost = {
    nowMs: () => now,
    readLocalInput: () => ({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 }),
    sendLocalInput: () => {},
    onStepped: () => {},
    emitStats: () => {},
    emitStalled: () => {},
    emitStallCleared: () => {},
    fail: () => {},
  };
  const driver = new EngineDriver(bridge, host, {
    attemptId: 1,
    localSlot: 0,
    activeSlotMask: 0b0011,
    delayFrames: 2,
    mode: 'rollback',
  });
  now = 1_000 + PEER_PHANTOM_MS + 10;
  assert.deepEqual(driver.getPhantomSlots(), [1]);
  driver.pause();
  driver.resume();
  assert.deepEqual(driver.getPhantomSlots(), []);
  assert.equal(steps, 0);
});

test('diagnostics checkFreeze falls back asynchronously to worker health sampler when local 2d is unavailable', async () => {
  const docTarget = new EventTarget();
  // SAFETY: minimal Document stub returning null elements for diagnostics OffscreenCanvas/worker health test.
  const doc = Object.assign(Object.assign(docTarget, Object.create(null)) satisfies object as Document, {
    visibilityState: 'visible',
    getElementById: () => null,
    createElement: () => {
      throw new Error('no 2d canvas');
    },
  });
  const policy = startCapturePolicy({
    doc,
    search: '',
    localStorage: null,
    sessionStorage: null,
    storageEventTarget: null,
  });
  const capturedReasons: string[] = [];
  const diag = createDiagnosticsMonitor({
    doc,
    policy,
    localStorage: null,
    getFrame: () => 60,
    sampleWorkerCanvasHealth: async () => ({
      meanR: 250,
      meanG: 250,
      meanB: 250,
      brightness: 250,
      stdev: 0,
      range: 0,
      paleRatio: 1,
      yellowGreenRatio: 0,
      solidPale: true,
    }),
    captureWorkerFrame: async () => ({ frame: 60, bytes: new Uint8Array([0xff, 0xd8, 0xff]) }),
    onScreenshot: (cap) => {
      capturedReasons.push(cap.reason);
    },
  });
  diag.checkFreeze({ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    diag.logLines.some((l) => l.includes('CANVAS-HEALTH solidPale=true f=60')),
    true,
  );
  assert.deepEqual(capturedReasons, ['freeze']);
  diag.dispose();
  policy.dispose();
});

test('diagnostics checkFreeze and periodic screenshot share one worker capture at frame 300', async () => {
  const docTarget = new EventTarget();
  // SAFETY: minimal Document stub returning null elements for frame-300 shared capture test.
  const doc = Object.assign(Object.assign(docTarget, Object.create(null)) satisfies object as Document, {
    visibilityState: 'visible',
    getElementById: () => null,
    createElement: () => {
      throw new Error('no 2d canvas');
    },
  });
  const policy = startCapturePolicy({
    doc,
    search: '',
    localStorage: null,
    sessionStorage: null,
    storageEventTarget: null,
  });
  let workerCaptureCalls = 0;
  const capturedReasons: string[] = [];
  const diag = createDiagnosticsMonitor({
    doc,
    policy,
    localStorage: null,
    getFrame: () => 300,
    captureWorkerFrame: async () => {
      workerCaptureCalls += 1;
      await new Promise((r) => setTimeout(r, 5));
      return { frame: 300, bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) };
    },
    onScreenshot: (cap) => {
      capturedReasons.push(cap.reason);
    },
  });
  diag.checkFreeze({ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(workerCaptureCalls, 1);
  assert.deepEqual(capturedReasons, ['periodic']);
  diag.dispose();
  policy.dispose();
});

test('diagnostics sampleCanvasHealthAsync falls back to worker health sampler', async () => {
  const docTarget = new EventTarget();
  // SAFETY: minimal Document stub returning null elements for diagnostics OffscreenCanvas/worker health test.
  const doc = Object.assign(Object.assign(docTarget, Object.create(null)) satisfies object as Document, {
    visibilityState: 'visible',
    getElementById: () => null,
    createElement: () => {
      throw new Error('no 2d canvas');
    },
  });
  const policy = startCapturePolicy({
    doc,
    search: '',
    localStorage: null,
    sessionStorage: null,
    storageEventTarget: null,
  });
  const diag = createDiagnosticsMonitor({
    doc,
    policy,
    localStorage: null,
    sampleWorkerCanvasHealth: async () => ({
      meanR: 120,
      meanG: 130,
      meanB: 140,
      brightness: 130,
      stdev: 18,
      range: 64,
      paleRatio: 0,
      yellowGreenRatio: 0,
      solidPale: false,
    }),
  });
  assert.equal(diag.sampleCanvasHealth(), null);
  const h = await diag.sampleCanvasHealthAsync();
  assert.equal(h?.brightness, 130);
  assert.equal(h?.solidPale, false);
  diag.dispose();
  policy.dispose();
});

test('rom-zip supports .ndd entries and async chunked extraction', async () => {
  const ddBytes = new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x50]);
  const zipped = zipSync({ 'expansion/SMASH64.NDD': ddBytes }, { level: 0 });
  assert.deepEqual(extractRomFromZip(zipped), { name: 'SMASH64.NDD', bytes: ddBytes });
  const bigNdd = new Uint8Array(300 * 1024).fill(7);
  const bigZip = zipSync({ 'big.ndd': bigNdd }, { level: 0 });
  const out = await extractRomFromZipAsync(bigZip);
  assert.equal(out.name, 'big.ndd');
  assert.equal(out.bytes.byteLength, bigNdd.byteLength);
});

interface FakeCursorReq {
  result: { key: string | number; value: LegacyCursorValue; continue: () => void } | null;
  onsuccess: ((ev: Event) => void) | null;
  onerror: ((ev: Event) => void) | null;
}

function createInMemoryMigrationHarnesses(v1Rows: ReadonlyArray<{ key: string; value: LegacyCursorValue }>) {
  const memStore = new Map<string, string>();
  const storage: MigrationStorageLike = {
    getItem: (k) => memStore.get(k) ?? null,
    setItem: (k, v) => void memStore.set(k, v),
  };
  const v2Map = new Map<
    string,
    { sha256: string; name: string; sizeBytes: number; savedAtMs: number; buffer?: ArrayBuffer | undefined }
  >();
  const makeLegacyDb = (failCursorRead = false): MigrationDbLike => ({
    transaction: () => ({
      oncomplete: null,
      onerror: null,
      onabort: null,
      objectStore: () => ({
        openCursor: () => {
          let idx = 0;
          const req: FakeCursorReq = { result: null, onsuccess: null, onerror: null };
          const advance = () => {
            if (failCursorRead) {
              req.onerror?.(new Event('error'));
              return;
            }
            if (idx < v1Rows.length) {
              const row = v1Rows[idx]!;
              idx += 1;
              req.result = { key: row.key, value: row.value, continue: () => queueMicrotask(advance) };
            } else {
              req.result = null;
            }
            req.onsuccess?.(new Event('success'));
          };
          queueMicrotask(advance);
          return req;
        },
      }),
    }),
    close: () => {},
  });
  const makeV2Db = (): RomDbLike => ({
    transaction: () => {
      const tx: RomIdbTx = {
        error: null,
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore: (): RomIdbStore => ({
          put: (val) => {
            v2Map.set(val.sha256, val);
            queueMicrotask(() => tx.oncomplete?.(new Event('complete')));
            return { error: null };
          },
          delete: () => {},
          get: (key) => {
            const req: RomIdbStore['get'] extends (k: string) => infer R ? R : never = {
              result: v2Map.get(key) ?? null,
              onsuccess: null,
            };
            queueMicrotask(() => req.onsuccess?.(new Event('success')));
            return req;
          },
          getAll: () => {
            const req: NonNullable<RomIdbStore['getAll']> extends () => infer R ? R : never = {
              result: [...v2Map.values()],
              onsuccess: null,
              onerror: null,
            };
            queueMicrotask(() => req.onsuccess?.(new Event('success')));
            return req;
          },
        }),
      };
      return tx;
    },
    close: () => {},
  });
  return { memStore, storage, v2Map, makeLegacyDb, makeV2Db };
}

test('rom-library migrates v1 kaillera-rom-cache entries into v2 store once and persists done marker', async () => {
  resetLegacyMigrationState();
  const legacyBytes = new Uint8Array([0x80, 0x37, 0x12, 0x40, 9, 8, 7, 6]);
  const { memStore, storage, v2Map, makeLegacyDb, makeV2Db } = createInMemoryMigrationHarnesses([
    {
      key: 'a'.repeat(64),
      value: {
        blob: legacyBytes.buffer,
        name: 'LegacySmash.z64',
        size: legacyBytes.byteLength,
        source: 'local',
        verified: false,
        addedAt: 12345,
      },
    },
  ]);

  const listed = await listCachedRoms({
    openLegacyDb: async () => makeLegacyDb(),
    openDb: async () => makeV2Db(),
    migrationStorage: storage,
  });
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.sha256, 'a'.repeat(64));
  assert.equal(listed[0]?.name, 'LegacySmash.z64');
  assert.equal(listed[0]?.savedAtMs, 12345);
  assert.equal(memStore.get(LEGACY_V1_MIGRATION_DONE_KEY), '1');

  // Simulate user deleting the ROM and reloading in a new session: done flag prevents re-import.
  v2Map.clear();
  resetLegacyMigrationState();
  const afterReload = await listCachedRoms({
    openLegacyDb: async () => makeLegacyDb(),
    openDb: async () => makeV2Db(),
    migrationStorage: storage,
  });
  assert.equal(afterReload.length, 0);
});

test('rom-library migrates bare ArrayBuffer stored under v1 current key using sha256 digest', async () => {
  resetLegacyMigrationState();
  const rawBytes = new Uint8Array([0x80, 0x37, 0x12, 0x40, 1, 2, 3, 4, 5, 6]);
  const expectedSha = await sha256RomBytes(rawBytes);
  const { storage, makeLegacyDb, makeV2Db } = createInMemoryMigrationHarnesses([
    { key: 'current', value: rawBytes.buffer },
  ]);
  const listed = await listCachedRoms({
    openLegacyDb: async () => makeLegacyDb(),
    openDb: async () => makeV2Db(),
    migrationStorage: storage,
  });
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.sha256, expectedSha);
  assert.notEqual(listed[0]?.sha256, 'current');
});

test('rom-library retries v1 migration on subsequent load after legacy read error without setting done flag', async () => {
  resetLegacyMigrationState();
  const legacyBytes = new Uint8Array([0x80, 0x37, 0x12, 0x40, 4, 5, 6, 7]);
  const { memStore, storage, makeLegacyDb, makeV2Db } = createInMemoryMigrationHarnesses([
    {
      key: 'b'.repeat(64),
      value: { blob: legacyBytes.buffer, name: 'RetrySmash.z64', addedAt: 999 },
    },
  ]);

  const firstAttempt = await listCachedRoms({
    openLegacyDb: async () => makeLegacyDb(true),
    openDb: async () => makeV2Db(),
    migrationStorage: storage,
  });
  assert.equal(firstAttempt.length, 0);
  assert.equal(memStore.get(LEGACY_V1_MIGRATION_DONE_KEY), undefined);

  // Next reload with healthy legacy DB must retry and import the ROM.
  resetLegacyMigrationState();
  const secondAttempt = await listCachedRoms({
    openLegacyDb: async () => makeLegacyDb(false),
    openDb: async () => makeV2Db(),
    migrationStorage: storage,
  });
  assert.equal(secondAttempt.length, 1);
  assert.equal(secondAttempt[0]?.sha256, 'b'.repeat(64));
  assert.equal(memStore.get(LEGACY_V1_MIGRATION_DONE_KEY), '1');
});

test('createDefaultPeerConnection forwards sender getParameters/setParameters to tuneVideoSenderParameters', async () => {
  let storedParams: RTCRtpSendParameters = {
    transactionId: 'tx-1',
    codecs: [],
    headerExtensions: [],
    rtcp: {},
    encodings: [{ active: true }],
  };
  const fakeBrowserPc: BrowserRtcPeerConnectionLike = {
    signalingState: 'stable',
    createDataChannel: () => {
      throw new Error('unused');
    },
    createOffer: async () => ({ type: 'offer', sdp: 'v=0' }),
    createAnswer: async () => ({ type: 'answer', sdp: 'v=0' }),
    setLocalDescription: async () => {},
    setRemoteDescription: async () => {},
    addTransceiver: () => ({
      mid: '0',
      sender: {
        track: null,
        replaceTrack: async () => {},
        getParameters: () => storedParams,
        setParameters: async (next: RTCRtpSendParameters) => {
          storedParams = next;
        },
      },
      stop: () => {},
    }),
    ontrack: null,
    getStats: async () => {
      throw new Error('unused');
    },
    close: () => {},
  };
  const minimal = createDefaultPeerConnection([], () => fakeBrowserPc);
  const tx = minimal.addTransceiver?.('video', { direction: 'sendonly' });
  assert.ok(tx);
  const applied = await tuneVideoSenderParameters(tx.sender);
  assert.equal(applied, true);
  assert.equal(storedParams.encodings[0]?.maxBitrate, VIDEO_MAX_BITRATE_BPS);
  assert.equal(storedParams.encodings[0]?.maxFramerate, VIDEO_MAX_FRAMERATE);
  assert.equal(storedParams.degradationPreference, 'maintain-framerate');
});

test('preferVideoCodecsSdp and addVideoBitrateCapSdp tune all active m=video sections and skip inactive/port-0', () => {
  const multiSdp = [
    'v=0',
    'o=- 1 1 IN IP4 0.0.0.0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 98',
    'c=IN IP4 0.0.0.0',
    'a=rtpmap:96 VP8/90000',
    'a=rtpmap:98 H264/90000',
    'a=inactive',
    'm=video 0 UDP/TLS/RTP/SAVPF 96 98',
    'a=rtpmap:96 VP8/90000',
    'a=rtpmap:98 H264/90000',
    'm=video 11 UDP/TLS/RTP/SAVPF 96 98',
    'c=IN IP4 0.0.0.0',
    'a=rtpmap:96 VP8/90000',
    'a=rtpmap:98 H264/90000',
    'm=video 13 UDP/TLS/RTP/SAVPF 96 98',
    'c=IN IP4 0.0.0.0',
    'a=rtpmap:96 VP9/90000',
    'a=rtpmap:98 H264/90000',
  ].join('\r\n');
  const tuned = addVideoBitrateCapSdp(preferVideoCodecsSdp(multiSdp), VIDEO_BITRATE_CAP_KBPS);
  const lines = tuned.split('\r\n');
  assert.equal(lines.includes('m=video 9 UDP/TLS/RTP/SAVPF 96 98'), true);
  assert.equal(lines.includes('m=video 0 UDP/TLS/RTP/SAVPF 96 98'), true);
  assert.equal(lines.includes('m=video 11 UDP/TLS/RTP/SAVPF 98 96'), true);
  assert.equal(lines.includes('m=video 13 UDP/TLS/RTP/SAVPF 98 96'), true);
  assert.equal(lines.filter((l) => l === `b=AS:${VIDEO_BITRATE_CAP_KBPS}`).length, 2);
});
