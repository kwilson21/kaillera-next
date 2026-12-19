import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GamepadEnv, PadReading } from '../../web/input/gamepad-manager.ts';
import {
  SWITCH2_ENABLED_STATUS,
  SWITCH2_FILTERS,
  SWITCH2_READY_STATUS,
  SWITCH2_VENDOR_ID,
  type Switch2Host,
  type UsbConfiguration,
  type UsbDevice,
} from '../../web/input/switch2-usb.ts';
import { mountGamepadUiBinder } from '../../web/play/gamepad-ui-binder.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';

class FakeEl {
  textContent: string | null = '';
  hidden = false;
  focused = false;
  clicked = 0;
  readonly classes = new Set<string>();
  readonly listeners = new Map<string, Set<() => void>>();

  readonly classList = {
    add: (name: string): void => void this.classes.add(name),
    remove: (name: string): void => void this.classes.delete(name),
    toggle: (name: string, force?: boolean): boolean => {
      const next = force ?? !this.classes.has(name);
      if (next) this.classes.add(name);
      else this.classes.delete(name);
      return next;
    },
    contains: (name: string): boolean => this.classes.has(name),
  };

  addEventListener(type: string, fn: () => void): void {
    const set = this.listeners.get(type) ?? new Set<() => void>();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  click(): void {
    this.clicked += 1;
    for (const fn of Array.from(this.listeners.get('click') ?? [])) fn();
  }

  focus(): void {
    this.focused = true;
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

function createFakeDom() {
  const byId = new Map<string, FakeEl>();
  for (const id of [
    PLAY_IDS.lobbyGamepadBar,
    PLAY_IDS.lobbyGamepadText,
    PLAY_IDS.lobbySwitch2Btn,
    PLAY_IDS.lobbyGamepadSettingsBtn,
    PLAY_IDS.gamepadStatus,
    PLAY_IDS.gamepadIndicator,
    PLAY_IDS.game,
    PLAY_IDS.switch2Status,
    PLAY_IDS.switch2ConnectBtn,
    PLAY_IDS.touchBar,
  ]) {
    byId.set(id, new FakeEl());
  }
  byId.get(PLAY_IDS.lobbyGamepadBar)!.hidden = true;
  byId.get(PLAY_IDS.lobbySwitch2Btn)!.hidden = true;
  byId.get(PLAY_IDS.lobbyGamepadSettingsBtn)!.hidden = true;
  const settingsTab = new FakeEl();
  const docListeners = new Map<string, Set<() => void>>();

  // SAFETY: bare Document stub supplying only DOM methods accessed by mountGamepadUiBinder.
  const doc = {
    readyState: 'complete',
    visibilityState: 'visible',
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: (sel: string) => (sel === '.kn-lobby-tab[data-lobby-tab="settings"]' ? settingsTab : null),
    addEventListener: (type: string, fn: () => void) => {
      const set = docListeners.get(type) ?? new Set<() => void>();
      set.add(fn);
      docListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: () => void) => {
      docListeners.get(type)?.delete(fn);
    },
  } satisfies object as Document;

  return { doc, byId, settingsTab, docListeners };
}

function createGamepadEnv(getPads: () => readonly PadReading[]) {
  const mem = new Map<string, string>();
  const padListeners = new Set<() => void>();
  return {
    env: {
      getGamepads: getPads,
      storage: {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => void mem.set(k, v),
        removeItem: (k: string) => void mem.delete(k),
      },
      getRomHash: () => null,
      now: () => 0,
      listen: (fn: () => void) => void padListeners.add(fn),
      unlisten: (fn: () => void) => void padListeners.delete(fn),
      every: () => () => {},
      warn: () => {},
    } satisfies GamepadEnv,
    poll: () => {
      for (const fn of Array.from(padListeners)) fn();
    },
  };
}

function makePad(id: string): PadReading {
  return {
    id,
    mapping: 'standard',
    connected: true,
    buttons: Array.from({ length: 17 }, () => ({ pressed: false })),
    axes: [0, 0, 0, 0],
  };
}

function createUsbDevice(opts?: { readonly claimError?: string }): UsbDevice {
  const config: UsbConfiguration = {
    interfaces: [
      {
        interfaceNumber: 1,
        alternates: [
          {
            endpoints: [
              { endpointNumber: 4, type: 'bulk', direction: 'out' },
              { endpointNumber: 5, type: 'bulk', direction: 'in' },
            ],
          },
        ],
      },
    ],
  };
  let opened = false;
  return {
    vendorId: SWITCH2_VENDOR_ID,
    productId: 0x2069,
    get opened() {
      return opened;
    },
    configuration: config,
    async open() {
      opened = true;
    },
    async selectConfiguration() {},
    async claimInterface() {
      if (opts?.claimError) throw new DOMException('Busy', opts.claimError);
    },
    async transferOut() {
      return { status: 'ok' };
    },
    async transferIn() {
      return { status: 'ok' };
    },
    async clearHalt() {},
    async releaseInterface() {},
    async close() {
      opened = false;
    },
  };
}

const waitFor = async (cond: () => boolean, timeoutMs = 3000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.equal(cond(), true, 'Timed out waiting for condition');
};

test('Option A lobby bar covers all WebUSB, waking, retry, connected, Settings, spectator, and Safari states', async (t) => {
  const dom = createFakeDom();
  const bar = dom.byId.get(PLAY_IDS.lobbyGamepadBar)!;
  const text = dom.byId.get(PLAY_IDS.lobbyGamepadText)!;
  const connectBtn = dom.byId.get(PLAY_IDS.lobbySwitch2Btn)!;
  const settingsBtn = dom.byId.get(PLAY_IDS.lobbyGamepadSettingsBtn)!;

  let spectator = false;
  let pads: readonly PadReading[] = [];
  let requestCalls = 0;
  let lastFilters: typeof SWITCH2_FILTERS | null = null;
  let nextDevice: UsbDevice | 'cancel' = 'cancel';

  const visListeners = new Set<() => void>();
  const switch2Host: Switch2Host = {
    navigator: {
      usb: {
        requestDevice: async (opts) => {
          requestCalls += 1;
          lastFilters = opts.filters;
          if (nextDevice === 'cancel') throw new DOMException('Cancelled', 'NotFoundError');
          return nextDevice;
        },
        getDevices: async () => [],
        addEventListener: () => {},
      },
      getGamepads: () => pads,
    },
    document: {
      readyState: 'complete',
      get visibilityState() {
        return dom.doc.visibilityState;
      },
      getElementById: (id) => dom.byId.get(id) ?? null,
      addEventListener: (type, fn) => {
        if (type === 'visibilitychange') visListeners.add(fn);
      },
      removeEventListener: (type, fn) => {
        if (type === 'visibilitychange') visListeners.delete(fn);
      },
    },
    console: { info: () => {} },
  };

  const padEnv = createGamepadEnv(() => pads);
  const binder = mountGamepadUiBinder({
    doc: dom.doc,
    inputSab: null,
    getTouchSink: () => null,
    getRomHash: () => null,
    getLocalSlot: () => 0,
    isSpectator: () => spectator,
    isPlaying: () => false,
    getS7Binders: () => null,
    switch2Host,
    gamepadEnv: padEnv.env,
  });
  t.after(() => binder.dispose());

  // 1. No controller + WebUSB supported + no granted device -> prompt bar with Connect pill.
  await waitFor(() => !bar.hidden);
  assert.equal(text.textContent, 'No controller · Switch 2 USB-C?');
  assert.equal(connectBtn.hidden, false);
  assert.equal(settingsBtn.hidden, true);
  assert.equal(bar.classList.contains('is-prompt'), true);

  // 2. Spectator hides bar completely.
  spectator = true;
  binder.sync();
  assert.equal(bar.hidden, true);
  assert.equal(connectBtn.hidden, true);
  assert.equal(settingsBtn.hidden, true);
  spectator = false;
  binder.sync();
  assert.equal(bar.hidden, false);

  // 3. Clicking Connect when user cancels shows status + keeps Connect pill for retry.
  connectBtn.click();
  await waitFor(() => text.textContent === 'No controller selected.');
  assert.equal(requestCalls, 1);
  assert.deepEqual(lastFilters, SWITCH2_FILTERS);
  assert.equal(bar.classList.contains('is-status'), true);
  assert.equal(bar.classList.contains('is-prompt'), true);
  assert.equal(connectBtn.hidden, false);
  assert.equal(settingsBtn.hidden, true);

  // 4. Clicking Connect when claim fails shows error + retry pill.
  nextDevice = createUsbDevice({ claimError: 'SecurityError' });
  connectBtn.click();
  await waitFor(() => Boolean(text.textContent?.includes('Another app may be using the controller')));
  assert.equal(connectBtn.hidden, false);
  assert.equal(bar.classList.contains('is-status'), true);

  // 5. Clicking Connect with healthy device wakes controller, hides Connect pill, transitions to enabled status.
  nextDevice = createUsbDevice();
  connectBtn.click();
  await waitFor(() => text.textContent === SWITCH2_ENABLED_STATUS);
  assert.equal(connectBtn.hidden, true);
  assert.equal(bar.classList.contains('is-waking'), true);

  // 6. Switch 2 Pro pad detected -> connected bar + Settings button + syncs Switch 2 ready state.
  pads = [makePad('Switch 2 Pro Controller (Vendor: 057e Product: 2069)')];
  padEnv.poll();
  assert.equal(bar.hidden, false);
  assert.equal(bar.classList.contains('is-connected'), true);
  assert.equal(connectBtn.hidden, true);
  assert.equal(settingsBtn.hidden, false);
  assert.ok(text.textContent?.includes('('));
  assert.equal(binder.switch2.getState().status, SWITCH2_READY_STATUS);
  assert.equal(binder.switch2.getState().connectVisible, false);

  // 7. Clicking Settings switches to and focuses the Settings tab.
  settingsBtn.click();
  assert.equal(dom.settingsTab.clicked, 1);
  assert.equal(dom.settingsTab.focused, true);

  // 8. Disconnecting the Switch 2 Pro clears stale ready status and restores prompt + Connect pill.
  pads = [];
  padEnv.poll();
  assert.equal(binder.switch2.getState().status, '');
  assert.equal(binder.switch2.getState().connectVisible, true);
  assert.equal(bar.hidden, false);
  assert.equal(text.textContent, 'No controller · Switch 2 USB-C?');
  assert.equal(bar.classList.contains('is-prompt'), true);
  assert.equal(connectBtn.hidden, false);
  assert.equal(settingsBtn.hidden, true);

  // 9. Reconnecting Pro2 restores connected bar and syncs ready state again.
  pads = [makePad('Switch 2 Pro Controller (Vendor: 057e Product: 2069)')];
  padEnv.poll();
  assert.equal(binder.switch2.getState().status, SWITCH2_READY_STATUS);
  assert.equal(binder.switch2.getState().connectVisible, false);

  // 10. dispose() detaches lobby click and visibilitychange listeners.
  assert.equal(visListeners.size, 1);
  binder.dispose();
  assert.equal(connectBtn.listenerCount('click'), 0);
  assert.equal(settingsBtn.listenerCount('click'), 0);
  assert.equal(visListeners.size, 0);
});

test('Option A lobby bar stays hidden on non-WebUSB browsers until a controller is detected', (t) => {
  const dom = createFakeDom();
  const bar = dom.byId.get(PLAY_IDS.lobbyGamepadBar)!;
  const text = dom.byId.get(PLAY_IDS.lobbyGamepadText)!;
  const connectBtn = dom.byId.get(PLAY_IDS.lobbySwitch2Btn)!;
  const settingsBtn = dom.byId.get(PLAY_IDS.lobbyGamepadSettingsBtn)!;

  let pads: readonly PadReading[] = [];
  const padEnv = createGamepadEnv(() => pads);
  const binder = mountGamepadUiBinder({
    doc: dom.doc,
    inputSab: null,
    getTouchSink: () => null,
    getRomHash: () => null,
    getLocalSlot: () => 0,
    isSpectator: () => false,
    isPlaying: () => false,
    getS7Binders: () => null,
    switch2Host: { navigator: {}, console: { info: () => {} } },
    gamepadEnv: padEnv.env,
  });
  t.after(() => binder.dispose());

  // Safari/Firefox with no controller -> bar stays hidden.
  assert.equal(bar.hidden, true);
  assert.equal(connectBtn.hidden, true);
  assert.equal(settingsBtn.hidden, true);

  // Connecting an Xbox controller shows the connected bar with Settings button.
  pads = [makePad('Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)')];
  padEnv.poll();
  assert.equal(bar.hidden, false);
  assert.equal(bar.classList.contains('is-connected'), true);
  assert.equal(connectBtn.hidden, true);
  assert.equal(settingsBtn.hidden, false);
  assert.ok(text.textContent?.includes('Xbox'));
  assert.ok(text.textContent?.includes('('));

  binder.dispose();
});
