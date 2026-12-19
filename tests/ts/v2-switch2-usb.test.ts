import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import {
  claimHint,
  failureText,
  findEndpoints,
  isPro2Gamepad,
  isSwitch2Pro,
  replyThenGap,
  startSwitch2Usb,
  SWITCH2_COMMANDS,
  SWITCH2_ENABLED_STATUS,
  SWITCH2_FILTERS,
  SWITCH2_PRODUCT_IDS,
  SWITCH2_READY_STATUS,
  SWITCH2_VENDOR_ID,
  type ListedGamepad,
  type Switch2Control,
  type Switch2Host,
  type UsbConfiguration,
  type UsbDevice,
} from '../../web/input/switch2-usb.ts';

const FAST = { replyTimeoutMs: 5, gapMs: 0 };

function createMockConfig(mode: 'full' | 'noIn' | 'noOut' | 'noInterface'): UsbConfiguration {
  const hid = {
    interfaceNumber: 0,
    alternates: [{ endpoints: [{ endpointNumber: 1, type: 'bulk', direction: 'in' }] }],
  };
  if (mode === 'noInterface') return { interfaces: [hid] };
  const endpoints = [
    { endpointNumber: 3, type: 'interrupt', direction: 'out' },
    ...(mode === 'noOut' ? [] : [{ endpointNumber: 4, type: 'bulk', direction: 'out' }]),
    ...(mode === 'noIn' ? [] : [{ endpointNumber: 5, type: 'bulk', direction: 'in' }]),
  ];
  return { interfaces: [hid, { interfaceNumber: 1, alternates: [{ endpoints }] }] };
}

interface MockUsbDeviceHandle {
  readonly device: UsbDevice;
  readonly sent: Uint8Array[];
  readonly ops: string[];
}

function createMockUsbDevice(opts?: {
  readonly vendorId?: number;
  readonly productId?: number;
  readonly opened?: boolean;
  readonly config?: UsbConfiguration | null;
  readonly claimError?: string;
  readonly stallCommand?: number;
  readonly hangWrite?: boolean;
  readonly readMode?: 'ok' | 'reject' | 'hang';
}): MockUsbDeviceHandle {
  const sent: Uint8Array[] = [];
  const ops: string[] = [];
  const pendingRejects: ((err: Error) => void)[] = [];
  let opened = opts?.opened ?? false;
  let configuration: UsbConfiguration | null = opts?.config === undefined ? createMockConfig('full') : opts.config;
  let writeCount = 0;

  const device: UsbDevice = {
    vendorId: opts?.vendorId ?? SWITCH2_VENDOR_ID,
    productId: opts?.productId ?? 0x2069,
    get opened() {
      return opened;
    },
    get configuration() {
      return configuration;
    },
    async open() {
      ops.push('open');
      opened = true;
    },
    async selectConfiguration(val: number) {
      ops.push(`selectConfiguration:${val}`);
      configuration = createMockConfig('full');
    },
    async claimInterface(val: number) {
      ops.push(`claimInterface:${val}`);
      if (opts?.claimError) throw new DOMException('Claim blocked', opts.claimError);
    },
    async transferOut(endpoint: number, data: Uint8Array) {
      writeCount += 1;
      ops.push(`transferOut:${endpoint}:${writeCount}`);
      if (opts?.hangWrite) return new Promise<{ readonly status: string }>(() => {});
      sent.push(new Uint8Array(data));
      return { status: writeCount === opts?.stallCommand ? 'stall' : 'ok' };
    },
    transferIn(endpoint: number, length: number) {
      ops.push(`transferIn:${endpoint}:${length}`);
      if (opts?.readMode === 'reject') return Promise.reject(new DOMException('read err', 'NetworkError'));
      if (opts?.readMode === 'hang') {
        return new Promise((_, reject) => {
          pendingRejects.push(reject);
        });
      }
      return Promise.resolve({ status: 'ok' });
    },
    async clearHalt(direction: 'out', endpoint: number) {
      ops.push(`clearHalt:${direction}:${endpoint}`);
    },
    async releaseInterface(val: number) {
      ops.push(`releaseInterface:${val}`);
    },
    async close() {
      ops.push('close');
      opened = false;
      for (const reject of pendingRejects.splice(0)) reject(new DOMException('aborted', 'AbortError'));
    },
  };
  return { device, sent, ops };
}

test('Switch 2 Pro constants, device matchers, and endpoint discovery match spec', () => {
  assert.equal(SWITCH2_VENDOR_ID, 0x057e);
  assert.deepEqual(SWITCH2_PRODUCT_IDS, [0x2069]);
  assert.deepEqual(SWITCH2_FILTERS, [{ vendorId: 0x057e, productId: 0x2069 }]);
  assert.equal(SWITCH2_COMMANDS.length, 17);
  assert.equal(SWITCH2_COMMANDS[0]?.[0], 0x03);
  assert.equal(SWITCH2_COMMANDS[16]?.[0], 0x09);

  assert.equal(isSwitch2Pro({ vendorId: 0x057e, productId: 0x2069 }), true);
  assert.equal(isSwitch2Pro({ vendorId: 0x057e, productId: 0x2009 }), false);
  assert.equal(isPro2Gamepad({ id: 'Switch 2 Pro Controller (Vendor: 057e Product: 2069)' }), true);
  assert.equal(isPro2Gamepad({ id: 'Xbox Wireless Controller' }), false);
  assert.equal(isPro2Gamepad(null), false);

  assert.deepEqual(findEndpoints(createMockConfig('full')), { out: 4, in: 5 });
  assert.deepEqual(findEndpoints(createMockConfig('noIn')), { out: 4, in: undefined });
  assert.throws(() => findEndpoints(createMockConfig('noInterface')), /USB interface 1 not found/);
  assert.throws(() => findEndpoints(createMockConfig('noOut')), /no bulk OUT endpoint/);

  assert.ok(claimHint('SecurityError').includes('Another app'));
  assert.equal(claimHint('NotFoundError'), '');
  assert.ok(
    failureText('NetworkError', 'busy', claimHint('NetworkError')).includes('Switch 2 controller: NetworkError: busy'),
  );
});

test('enable() sends 17 commands in order, guards concurrent calls, and clears halt on stall', async () => {
  const mock = createMockUsbDevice({ config: null, opened: false });
  const api = startSwitch2Usb({ console: { info: () => {} } });

  const [first, second] = await Promise.all([api.enable(mock.device, FAST), api.enable(mock.device, FAST)]);
  assert.deepEqual([first, second], [true, false]);
  assert.equal(mock.sent.length, 17);
  assert.deepEqual(mock.sent, [...SWITCH2_COMMANDS]);
  assert.equal(mock.ops[0], 'open');
  assert.equal(mock.ops[1], 'selectConfiguration:1');
  assert.equal(mock.ops[2], 'claimInterface:1');
  assert.equal(mock.ops.at(-2), 'releaseInterface:1');
  assert.equal(mock.ops.at(-1), 'close');

  const stalled = createMockUsbDevice({ stallCommand: 3 });
  await assert.rejects(api.enable(stalled.device, FAST), /handshake command 3 of 17: stall/);
  assert.ok(stalled.ops.includes('clearHalt:out:4'));
  assert.ok(stalled.ops.includes('releaseInterface:1'));
  assert.ok(stalled.ops.includes('close'));
});

test('replyThenGap bounds hanging transferIn reads and tolerates rejected reads', async () => {
  const hanging = createMockUsbDevice({ readMode: 'hang' });
  const start = Date.now();
  await replyThenGap(hanging.device, 5, 15, 0);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1000, `replyThenGap hung for ${elapsed}ms`);
  await hanging.device.close();

  const rejecting = createMockUsbDevice({ readMode: 'reject' });
  await replyThenGap(rejecting.device, 5, 15, 0);
});

test('startSwitch2Usb wires DOM controls, auto-enables granted devices, handles connect/disconnect and claim failures', async () => {
  const statusEl: Switch2Control = { textContent: '', hidden: true, addEventListener: () => {} };
  const clickListeners: (() => void)[] = [];
  const connectBtn: Switch2Control = {
    textContent: 'Connect Switch 2 Pro',
    hidden: true,
    addEventListener: (_t, fn) => void clickListeners.push(fn),
    removeEventListener: (_t, fn) => {
      const idx = clickListeners.indexOf(fn);
      if (idx >= 0) clickListeners.splice(idx, 1);
    },
  };
  const usbListeners = new Map<string, ((ev: { readonly device: UsbDevice }) => void)[]>();
  const padListeners = new Set<(ev: { readonly gamepad: ListedGamepad | null }) => void>();
  const grantedMock = createMockUsbDevice();
  const nonSwitch2Mock = createMockUsbDevice({ productId: 0x2009 });
  const chosenMock = createMockUsbDevice();
  const claimFailMock = createMockUsbDevice({ claimError: 'SecurityError' });
  let chooserThrows = true;

  const host: Switch2Host = {
    navigator: {
      usb: {
        requestDevice: async () => {
          if (chooserThrows) throw new DOMException('Cancelled', 'NotFoundError');
          return chosenMock.device;
        },
        getDevices: async () => [grantedMock.device, nonSwitch2Mock.device],
        addEventListener: (type, fn) => {
          usbListeners.set(type, [...(usbListeners.get(type) ?? []), fn]);
        },
      },
      getGamepads: () => [],
    },
    document: {
      readyState: 'complete',
      getElementById: (id) =>
        id === PLAY_IDS.switch2Status ? statusEl : id === PLAY_IDS.switch2ConnectBtn ? connectBtn : null,
      addEventListener: () => {},
    },
    console: { info: () => {} },
    addEventListener: (_t, fn) => void padListeners.add(fn),
    removeEventListener: (_t, fn) => void padListeners.delete(fn),
  };

  const api = startSwitch2Usb(host);
  const observedStates: string[] = [];
  const unsub = api.subscribe((s) => observedStates.push(`${s.connectVisible}:${s.status}`));
  assert.equal(api.isSupported(), true);

  const deadline = Date.now() + 3000;
  while (grantedMock.sent.length < 17 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(grantedMock.sent.length, 17);
  assert.equal(nonSwitch2Mock.sent.length, 0);
  assert.equal(statusEl.textContent, 'Switch 2 controller enabled — press any button.');
  assert.equal(connectBtn.hidden, true);

  // Pad pressed -> becomes ready and removes gamepadconnected listener.
  for (const fn of padListeners) fn({ gamepad: { id: 'Switch 2 Pro (Vendor: 057e Product: 2069)' } });
  assert.equal(statusEl.textContent, 'Switch 2 controller ready.');
  assert.equal(padListeners.size, 0);

  // USB connect event filters non-Switch-2 and triggers enable on Switch 2 claim failure -> shows CLAIM_HINT + Connect retry.
  for (const fn of usbListeners.get('connect') ?? []) fn({ device: nonSwitch2Mock.device });
  assert.equal(nonSwitch2Mock.ops.length, 0);
  for (const fn of usbListeners.get('connect') ?? []) fn({ device: claimFailMock.device });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(String(statusEl.textContent).includes('Another app may be using the controller'));
  assert.equal(connectBtn.hidden, false);

  // Disconnect clears status, removes gamepadconnected listener, and restores Connect button.
  for (const fn of usbListeners.get('disconnect') ?? []) fn({ device: grantedMock.device });
  assert.equal(statusEl.textContent, '');
  assert.equal(statusEl.hidden, true);
  assert.equal(connectBtn.hidden, false);
  assert.equal(padListeners.size, 0);

  // Click Connect -> NotFoundError reports 'No controller selected.'
  for (const fn of clickListeners.slice()) fn();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(statusEl.textContent, 'No controller selected.');

  // Click Connect -> chosen device enables.
  chooserThrows = false;
  for (const fn of clickListeners.slice()) fn();
  const d2 = Date.now() + 3000;
  while (chosenMock.sent.length < 17 && Date.now() < d2) {
    await new Promise((r) => setTimeout(r, 25));
  }
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(chosenMock.sent.length, 17);
  assert.ok(observedStates.length > 0);

  unsub();
  api.dispose();
  assert.equal(clickListeners.length, 0);
});

test('Switch2Usb handles readyState=loading, unsupported browser, immediate Pro2 gamepad, and dispose() mid-flight', async () => {
  // 1. Unsupported navigator.usb -> isSupported false, connect() safe no-op
  const unsupported = startSwitch2Usb({ navigator: {}, console: { info: () => {} } });
  assert.equal(unsupported.isSupported(), false);
  await unsupported.connect();
  assert.equal(unsupported.getState().supported, false);
  unsupported.dispose();

  // 2. readyState === 'loading': defers start until DOMContentLoaded; dispose() removes listener cleanly
  const domListeners = new Set<() => void>();
  let getDevicesCalled = 0;
  const loadingHost: Switch2Host = {
    navigator: {
      usb: {
        requestDevice: async () => createMockUsbDevice().device,
        getDevices: async () => {
          getDevicesCalled += 1;
          return [];
        },
        addEventListener: () => {},
      },
    },
    document: {
      readyState: 'loading',
      getElementById: () => null,
      addEventListener: (_t, fn) => void domListeners.add(fn),
      removeEventListener: (_t, fn) => void domListeners.delete(fn),
    },
    console: { info: () => {} },
  };
  const loadingApi = startSwitch2Usb(loadingHost);
  assert.equal(domListeners.size, 1);
  assert.equal(getDevicesCalled, 0);
  loadingApi.dispose();
  assert.equal(domListeners.size, 0);

  // Re-test DOMContentLoaded actually fires start() when not disposed
  const loadingApi2 = startSwitch2Usb(loadingHost);
  for (const fn of Array.from(domListeners)) fn();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(getDevicesCalled, 1);
  loadingApi2.dispose();

  // 3. Pad already present at end of enable() immediately sets 'Switch 2 controller ready.'
  const statusEl: Switch2Control = { textContent: '', hidden: true, addEventListener: () => {} };
  const readyPad = createMockUsbDevice();
  const readyApi = startSwitch2Usb({
    document: {
      readyState: 'complete',
      getElementById: (id) => (id === PLAY_IDS.switch2Status ? statusEl : null),
      addEventListener: () => {},
    },
    getGamepads: () => [{ id: 'Switch 2 Pro (Vendor: 057e Product: 2069)' }],
    addEventListener: () => {},
    console: { info: () => {} },
  });
  await readyApi.enable(readyPad.device, FAST);
  assert.equal(statusEl.textContent, 'Switch 2 controller ready.');
  readyApi.dispose();

  // 4. dispose() mid-enable() cancels sleep timers immediately and stops before remaining commands;
  //    dispose() mid-connect() does not start enable() after requestDevice resolves.
  const midStatus: Switch2Control = { textContent: '', hidden: true, addEventListener: () => {} };
  const midMock = createMockUsbDevice();
  const midApi = startSwitch2Usb({
    navigator: {
      usb: {
        requestDevice: () => new Promise(() => {}),
        getDevices: async () => [],
        addEventListener: () => {},
      },
    },
    document: {
      readyState: 'complete',
      getElementById: (id) => (id === PLAY_IDS.switch2Status ? midStatus : null),
      addEventListener: () => {},
    },
    console: { info: () => {} },
  });
  const enablePromise = midApi.enable(midMock.device, { replyTimeoutMs: 5, gapMs: 5000 });
  await new Promise((r) => setTimeout(r, 20));
  midApi.dispose();
  const enabledResult = await enablePromise;
  assert.equal(enabledResult, false);
  assert.ok(midMock.sent.length < 17, `expected aborted handshake < 17 cmds, got ${midMock.sent.length}`);
  assert.notEqual(midStatus.textContent, 'Switch 2 controller enabled — press any button.');

  const lateMock = createMockUsbDevice();
  const chooserResolvers: ((dev: UsbDevice) => void)[] = [];
  const midConnectApi = startSwitch2Usb({
    navigator: {
      usb: {
        requestDevice: () =>
          new Promise((resolve) => {
            chooserResolvers.push(resolve);
          }),
        getDevices: async () => [],
        addEventListener: () => {},
      },
    },
    console: { info: () => {} },
  });
  const connectPromise = midConnectApi.connect();
  midConnectApi.dispose();
  for (const resolve of chooserResolvers) resolve(lateMock.device);
  await connectPromise;
  assert.equal(lateMock.sent.length, 0);

  // 5. Hanging transferOut() hits writeTimeoutMs deadline, closes/releases device, frees inFlight for retry,
  //    and dispose() mid-transferOut aborts immediately and closes the in-flight device.
  let allowRetrySuccess = false;
  let retryWriteAttempt = 0;
  const baseHang = createMockUsbDevice({ hangWrite: true });
  const retryableDevice: UsbDevice = {
    ...baseHang.device,
    transferOut: async (ep, data) => {
      retryWriteAttempt += 1;
      if (!allowRetrySuccess) return new Promise<{ readonly status: string }>(() => {});
      return { status: ep >= 0 && data.length > 0 ? 'ok' : 'stall' };
    },
  };
  const writeTimeoutApi = startSwitch2Usb({ console: { info: () => {} } });
  await assert.rejects(
    () => writeTimeoutApi.enable(retryableDevice, { replyTimeoutMs: 5, gapMs: 0, writeTimeoutMs: 25 }),
    /timed out/,
  );
  assert.ok(baseHang.ops.includes('releaseInterface:1'));
  assert.ok(baseHang.ops.includes('close'));
  assert.equal(retryWriteAttempt, 1);
  allowRetrySuccess = true;
  assert.equal(
    await writeTimeoutApi.enable(retryableDevice, { replyTimeoutMs: 5, gapMs: 0, writeTimeoutMs: 50 }),
    true,
  );
  writeTimeoutApi.dispose();

  const abortHang = createMockUsbDevice({ hangWrite: true });
  const abortApi = startSwitch2Usb({ console: { info: () => {} } });
  const abortPromise = abortApi.enable(abortHang.device, { replyTimeoutMs: 5, gapMs: 0, writeTimeoutMs: 5000 });
  await new Promise((r) => setTimeout(r, 15));
  abortApi.dispose();
  assert.equal(await abortPromise, false);
  assert.ok(abortHang.ops.includes('close'));
});

test('Switch2Usb noteGamepadReady and visibilitychange auto-retry previously granted controllers', async (t) => {
  const statusEl: Switch2Control = { textContent: '', hidden: true, addEventListener: () => {} };
  const connectBtn: Switch2Control = { textContent: 'Connect Switch 2 Pro', hidden: true, addEventListener: () => {} };
  const visListeners = new Set<() => void>();
  const padListeners = new Set<(ev: { readonly gamepad: ListedGamepad | null }) => void>();
  let visibilityState = 'hidden';
  let getDevicesCalls = 0;
  let requestDeviceCalls = 0;
  let failClaim = true;
  let listedPads: ListedGamepad[] = [];

  const mock = createMockUsbDevice();
  const device: UsbDevice = {
    ...mock.device,
    async claimInterface(val: number) {
      mock.ops.push(`claimInterface:${val}`);
      if (failClaim) throw new DOMException('Claim blocked', 'SecurityError');
    },
  };

  const host: Switch2Host = {
    navigator: {
      usb: {
        requestDevice: async () => {
          requestDeviceCalls += 1;
          return device;
        },
        getDevices: async () => {
          getDevicesCalls += 1;
          return [device];
        },
        addEventListener: () => {},
      },
      getGamepads: () => listedPads,
    },
    document: {
      readyState: 'complete',
      get visibilityState() {
        return visibilityState;
      },
      getElementById: (id) =>
        id === PLAY_IDS.switch2Status ? statusEl : id === PLAY_IDS.switch2ConnectBtn ? connectBtn : null,
      addEventListener: (type, fn) => {
        if (type === 'visibilitychange') visListeners.add(fn);
      },
      removeEventListener: (type, fn) => {
        if (type === 'visibilitychange') visListeners.delete(fn);
      },
    },
    addEventListener: (_t, fn) => void padListeners.add(fn),
    removeEventListener: (_t, fn) => void padListeners.delete(fn),
    console: { info: () => {} },
  };

  const api = startSwitch2Usb(host);
  t.after(() => api.dispose());
  const events: string[] = [];
  api.subscribe((s) => events.push(`${s.connectVisible}:${s.status}`));

  const flushMicrotasks = async (): Promise<void> => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };
  const waitUntil = async (cond: () => boolean, ms = 3000): Promise<void> => {
    const deadline = Date.now() + ms;
    while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
    assert.equal(cond(), true, 'Timed out waiting for Switch 2 condition');
  };

  // Initial auto-wake fails with SecurityError -> retry pill shown.
  await waitUntil(() => String(statusEl.textContent).includes('Another app may be using the controller'));
  assert.equal(getDevicesCalls, 1);
  assert.equal(connectBtn.hidden, false);
  assert.equal(visListeners.size, 1);

  // Returning while hidden does NOT retry.
  for (const fn of visListeners) fn();
  await flushMicrotasks();
  assert.equal(getDevicesCalls, 1);

  // Returning while visible retries granted device WITHOUT calling requestDevice.
  failClaim = false;
  visibilityState = 'visible';
  for (const fn of visListeners) fn();
  await waitUntil(() => statusEl.textContent === SWITCH2_ENABLED_STATUS);
  assert.equal(mock.sent.length, 17);
  assert.equal(getDevicesCalls, 2);
  assert.equal(requestDeviceCalls, 0);
  assert.equal(connectBtn.hidden, true);

  // Once enabled, visibilitychange skips redundant getDevices().
  for (const fn of visListeners) fn();
  await flushMicrotasks();
  assert.equal(getDevicesCalls, 2);

  // noteGamepadReady transitions to ready once, clears gamepadconnected listener, and is idempotent.
  const countBefore = events.length;
  api.noteGamepadReady();
  assert.equal(statusEl.textContent, SWITCH2_READY_STATUS);
  assert.equal(connectBtn.hidden, true);
  assert.equal(padListeners.size, 0);
  const countAfter = events.length;
  assert.equal(countAfter, countBefore + 1);
  api.noteGamepadReady();
  assert.equal(events.length, countAfter);

  // While Pro2 gamepad is still listed, noteGamepadDisconnected is a no-op and visibilitychange skips retry.
  listedPads = [{ id: 'Switch 2 Pro (Vendor: 057e Product: 2069)' }];
  api.noteGamepadDisconnected();
  assert.equal(statusEl.textContent, SWITCH2_READY_STATUS);
  assert.equal(connectBtn.hidden, true);
  for (const fn of visListeners) fn();
  await flushMicrotasks();
  assert.equal(getDevicesCalls, 2);

  // Disconnected Pro2 entry (connected: false) is treated as absent -> clears stale ready status and retries.
  listedPads = [{ id: 'Switch 2 Pro (Vendor: 057e Product: 2069)', connected: false }];
  api.noteGamepadDisconnected();
  assert.equal(statusEl.textContent, '');
  assert.equal(connectBtn.hidden, false);
  for (const fn of visListeners) fn();
  await waitUntil(() => getDevicesCalls === 3 && statusEl.textContent === SWITCH2_ENABLED_STATUS);

  api.dispose();
  assert.equal(visListeners.size, 0);
});

test('Switch2Usb skips visibilitychange while enable() is in flight and aborts pending recheck on dispose()', async (t) => {
  const visListeners = new Set<() => void>();
  const resolvers: ((devices: readonly UsbDevice[]) => void)[] = [];
  let getDevicesCalls = 0;
  const mock = createMockUsbDevice();
  const host: Switch2Host = {
    navigator: {
      usb: {
        requestDevice: async () => mock.device,
        getDevices: () => {
          getDevicesCalls += 1;
          if (getDevicesCalls === 1) return Promise.resolve([]);
          return new Promise((resolve) => void resolvers.push(resolve));
        },
        addEventListener: () => {},
      },
      getGamepads: () => [],
    },
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      getElementById: () => null,
      addEventListener: (type, fn) => {
        if (type === 'visibilitychange') visListeners.add(fn);
      },
      removeEventListener: (type, fn) => {
        if (type === 'visibilitychange') visListeners.delete(fn);
      },
    },
    console: { info: () => {} },
  };
  const api = startSwitch2Usb(host);
  t.after(() => api.dispose());
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(getDevicesCalls, 1);

  // Trigger in-flight enable() with a long gap; visibilitychange must skip while inFlight.size > 0.
  const hangEnable = api.enable(mock.device, { replyTimeoutMs: 5, gapMs: 5000 });
  for (const fn of visListeners) fn();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(getDevicesCalls, 1);
  api.dispose();
  assert.equal(await hangEnable, false);

  // Dispose while recheckGranted's getDevices() is pending -> must not call enable() when it resolves.
  const lateMock = createMockUsbDevice();
  const pendingResolvers: ((devices: readonly UsbDevice[]) => void)[] = [];
  const vis2 = new Set<() => void>();
  let calls2 = 0;
  const api2 = startSwitch2Usb({
    navigator: {
      usb: {
        requestDevice: async () => lateMock.device,
        getDevices: () => {
          calls2 += 1;
          if (calls2 === 1) return Promise.resolve([]);
          return new Promise((resolve) => void pendingResolvers.push(resolve));
        },
        addEventListener: () => {},
      },
      getGamepads: () => [],
    },
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      getElementById: () => null,
      addEventListener: (type, fn) => {
        if (type === 'visibilitychange') vis2.add(fn);
      },
      removeEventListener: (type, fn) => {
        if (type === 'visibilitychange') vis2.delete(fn);
      },
    },
    console: { info: () => {} },
  });
  t.after(() => api2.dispose());
  await new Promise((r) => setTimeout(r, 0));
  for (const fn of vis2) fn();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(pendingResolvers.length, 1);
  api2.dispose();
  assert.equal(vis2.size, 0);
  for (const resolve of pendingResolvers) resolve([lateMock.device]);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(lateMock.sent.length, 0);
});

test('web/input/switch2-usb.ts and protocol helper satisfy v2 CSP and zero-window-global hygiene', () => {
  for (const rel of ['../../web/input/switch2-usb.ts', '../../web/input/switch2-usb-protocol.ts']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(/\bwindow\./.test(src), false, `${rel}: forbidden window.`);
    assert.equal(/\binnerHTML\b/.test(src), false, `${rel}: forbidden innerHTML`);
    assert.equal(/\.style\./.test(src), false, `${rel}: forbidden .style.`);
    assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(src), false, `${rel}: forbidden explicit any`);
  }
});
