/**
 * WebUSB wake-up handshake for the Nintendo Switch 2 Pro Controller (USB-C).
 *
 * The controller stays silent to browsers until the 17-command vendor handshake
 * is sent on the bulk endpoints of its vendor-specific interface (interface 1).
 * Once enabled, the HID interface streams reports and appears in
 * `navigator.getGamepads()` under the `Switch 2 Pro` profile.
 *
 * Pure ESM, zero window globals, zero explicit `any`.
 */

export const SWITCH2_VENDOR_ID = 0x057e;
export const SWITCH2_PRODUCT_IDS: readonly number[] = [0x2069];
export const SWITCH2_FILTERS = SWITCH2_PRODUCT_IDS.map((productId) => ({ vendorId: SWITCH2_VENDOR_ID, productId }));

const CONFIGURATION = 1;
const INTERFACE = 1; // vendor-specific (class 255); interface 0 is HID and stays with the OS

/** Handshake commands, sent in order. */
export const SWITCH2_COMMANDS: readonly Uint8Array[] = [
  [0x03, 0x91, 0x00, 0x0d, 0x00, 0x08, 0x00, 0x00, 0x01, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
  [0x07, 0x91, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00],
  [0x16, 0x91, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00],
  [
    0x15, 0x91, 0x00, 0x01, 0x00, 0x0e, 0x00, 0x00, 0x00, 0x02, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0xff, 0xff, 0xff,
  ],
  [
    0x15, 0x91, 0x00, 0x02, 0x00, 0x11, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
  ],
  [0x15, 0x91, 0x00, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00],
  [0x09, 0x91, 0x00, 0x07, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  [0x0c, 0x91, 0x00, 0x02, 0x00, 0x04, 0x00, 0x00, 0x27, 0x00, 0x00, 0x00],
  [0x11, 0x91, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00],
  [
    0x0a, 0x91, 0x00, 0x08, 0x00, 0x14, 0x00, 0x00, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x35, 0x00,
    0x46, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ],
  [0x0c, 0x91, 0x00, 0x04, 0x00, 0x04, 0x00, 0x00, 0x27, 0x00, 0x00, 0x00],
  [0x03, 0x91, 0x00, 0x0a, 0x00, 0x04, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00],
  [0x10, 0x91, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00],
  [0x01, 0x91, 0x00, 0x0c, 0x00, 0x00, 0x00, 0x00],
  [0x03, 0x91, 0x00, 0x01, 0x00, 0x00, 0x00],
  [0x0a, 0x91, 0x00, 0x02, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0x00],
  [0x09, 0x91, 0x00, 0x07, 0x00, 0x08, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
].map((bytes) => new Uint8Array(bytes));

export interface UsbEndpoint {
  readonly endpointNumber: number;
  readonly type: string;
  readonly direction: string;
}

export interface UsbConfiguration {
  readonly interfaces: readonly {
    readonly interfaceNumber: number;
    readonly alternates: readonly { readonly endpoints: readonly UsbEndpoint[] }[];
  }[];
}

export interface UsbTransferInResult {
  readonly status?: string;
  readonly data?: DataView | null;
}

export interface UsbDevice {
  readonly vendorId: number;
  readonly productId: number;
  readonly opened: boolean;
  readonly configuration: UsbConfiguration | null;
  open(): Promise<void>;
  selectConfiguration(value: number): Promise<void>;
  claimInterface(value: number): Promise<void>;
  transferOut(endpoint: number, data: Uint8Array): Promise<{ readonly status: string }>;
  transferIn(endpoint: number, length: number): Promise<UsbTransferInResult>;
  clearHalt(direction: 'out', endpoint: number): Promise<void>;
  releaseInterface(value: number): Promise<void>;
  close(): Promise<void>;
}

export interface Switch2State {
  readonly supported: boolean;
  readonly status: string;
  readonly connectVisible: boolean;
}

export interface EnableOptions {
  readonly replyTimeoutMs?: number;
  readonly gapMs?: number;
  readonly writeTimeoutMs?: number;
}

export interface Switch2Usb {
  readonly enable: (device: UsbDevice, opts?: EnableOptions) => Promise<boolean>;
  readonly isSupported: () => boolean;
  readonly connect: () => Promise<void>;
  readonly getState: () => Switch2State;
  readonly subscribe: (listener: (state: Switch2State) => void) => () => void;
  readonly dispose: () => void;
}

export interface Switch2Control {
  textContent: string | null;
  hidden: boolean | string;
  addEventListener(type: 'click', listener: () => void): void;
  removeEventListener?(type: 'click', listener: () => void): void;
}

export interface ListedGamepad {
  readonly id: string;
}

export interface UsbConnectionEvent {
  readonly device: UsbDevice;
}

export interface WebUsbLike {
  requestDevice(options: { readonly filters: typeof SWITCH2_FILTERS }): Promise<UsbDevice>;
  getDevices(): Promise<readonly UsbDevice[]>;
  addEventListener(type: 'connect' | 'disconnect', listener: (event: UsbConnectionEvent) => void): void;
  removeEventListener?(type: 'connect' | 'disconnect', listener: (event: UsbConnectionEvent) => void): void;
}

export interface Switch2DocumentLike {
  readonly readyState: string;
  getElementById(id: string): Switch2Control | null;
  addEventListener(type: 'DOMContentLoaded', listener: () => void): void;
  removeEventListener?(type: 'DOMContentLoaded', listener: () => void): void;
}

export interface Switch2Host {
  readonly navigator?:
    | {
        readonly usb?: WebUsbLike | undefined;
        getGamepads?(): ArrayLike<ListedGamepad | null>;
      }
    | undefined;
  readonly document?: Switch2DocumentLike | undefined;
  readonly getGamepads?: (() => ArrayLike<ListedGamepad | null>) | undefined;
  readonly console?: { info(message: string): void } | undefined;
  readonly addEventListener?:
    | ((type: 'gamepadconnected', listener: (event: { readonly gamepad: ListedGamepad | null }) => void) => void)
    | undefined;
  readonly removeEventListener?:
    | ((type: 'gamepadconnected', listener: (event: { readonly gamepad: ListedGamepad | null }) => void) => void)
    | undefined;
}

const CLAIM_HINT =
  'Another app may be using the controller — quit it and replug. On Windows the WinUSB driver may be needed, and on Linux a udev rule.';
const CLAIM_ERRORS: readonly string[] = ['SecurityError', 'NetworkError', 'InvalidStateError'];

export function isSwitch2Pro(device: { readonly vendorId: number; readonly productId: number }): boolean {
  return device.vendorId === SWITCH2_VENDOR_ID && SWITCH2_PRODUCT_IDS.includes(device.productId);
}

export interface UsbEndpoints {
  readonly out: number;
  readonly in: number | undefined;
}

export function findEndpoints(configuration: UsbConfiguration | null | undefined): UsbEndpoints {
  const iface = configuration?.interfaces.find((i) => i.interfaceNumber === INTERFACE);
  if (!iface) throw new Error(`USB interface ${INTERFACE} not found`);
  const endpoints = iface.alternates[0]?.endpoints ?? [];
  const out = endpoints.find((e) => e.type === 'bulk' && e.direction === 'out');
  const inbound = endpoints.find((e) => e.type === 'bulk' && e.direction === 'in');
  if (!out) throw new Error(`USB interface ${INTERFACE} has no bulk OUT endpoint`);
  return { out: out.endpointNumber, in: inbound?.endpointNumber };
}

export function claimHint(errorName: string): string {
  return CLAIM_ERRORS.includes(errorName) ? CLAIM_HINT : '';
}

export function failureText(errorName: string, message: string, hint: string): string {
  return `Switch 2 controller: ${errorName}: ${message}${hint ? ` ${hint}` : ''}`;
}

export function isPro2Gamepad(gamepad: { readonly id: string } | null | undefined): boolean {
  return Boolean(gamepad && /057e/i.test(gamepad.id) && /2069/.test(gamepad.id));
}

export interface WaitCancelHook {
  track(timer: ReturnType<typeof globalThis.setTimeout>, resolve: () => void): () => void;
}

const DEFAULT_WRITE_TIMEOUT_MS = 1000;

const waitMs = (ms: number, hook?: WaitCancelHook): Promise<void> =>
  new Promise((resolve) => {
    let untrack: (() => void) | undefined;
    const timer = globalThis.setTimeout(() => {
      untrack?.();
      resolve();
    }, ms);
    untrack = hook?.track(timer, resolve);
  });
function runBoundedUsb<T>(op: Promise<T>, ms: number, label: string, hook?: WaitCancelHook): Promise<T> {
  void op.catch(() => undefined);
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  let untrack: (() => void) | undefined;
  const deadline = new Promise<T>((_, reject) => {
    const abort = (msg: string): void => {
      untrack?.();
      reject(new DOMException(msg, 'TimeoutError'));
    };
    timer = globalThis.setTimeout(() => abort(`${label} timed out after ${ms}ms`), ms);
    untrack = hook?.track(timer, () => abort('disposed'));
  });
  return Promise.race([op, deadline]).finally(() => {
    untrack?.();
    if (timer !== undefined) globalThis.clearTimeout(timer);
  });
}
export async function replyThenGap(
  device: Pick<UsbDevice, 'transferIn'>,
  inbound: number | undefined,
  replyTimeoutMs: number,
  gapMs: number,
  hook?: WaitCancelHook,
): Promise<void> {
  if (inbound !== undefined)
    await runBoundedUsb(device.transferIn(inbound, 64), replyTimeoutMs, 'transferIn', hook).catch(() => undefined);
  await waitMs(gapMs, hook);
}

function defaultHost(): Switch2Host {
  const g = globalThis;
  // SAFETY: globalThis.navigator may expose WebUSB `usb` in Chromium; guarded at runtime by `isSupported()`.
  const nav = (typeof g.navigator !== 'undefined' ? g.navigator : undefined) as Switch2Host['navigator'];
  const doc = typeof g.document !== 'undefined' ? g.document : undefined;
  const wrapped = new Map<(event: { readonly gamepad: ListedGamepad | null }) => void, (ev: Event) => void>();
  return {
    navigator: nav,
    document: doc,
    console: g.console,
    addEventListener:
      typeof g.addEventListener === 'function'
        ? (type, listener) => {
            // SAFETY: `gamepadconnected` events are GamepadEvents carrying `.gamepad`.
            const fn =
              wrapped.get(listener) ?? ((ev: Event) => listener({ gamepad: (ev as GamepadEvent).gamepad ?? null }));
            wrapped.set(listener, fn);
            g.addEventListener(type, fn);
          }
        : undefined,
    removeEventListener:
      typeof g.removeEventListener === 'function'
        ? (type, listener) => {
            const fn = wrapped.get(listener);
            if (fn) {
              g.removeEventListener(type, fn);
              wrapped.delete(listener);
            }
          }
        : undefined,
  };
}

/**
 * Wire `#switch2-connect-btn` and `#switch2-status` (when present), re-enable
 * previously granted Switch 2 Pro controllers, and track USB connect/disconnect.
 */
export function startSwitch2Usb(host: Switch2Host = defaultHost()): Switch2Usb {
  const inFlight = new Set<UsbDevice>();
  const subscribers = new Set<(state: Switch2State) => void>();
  const pendingWaits = new Map<ReturnType<typeof globalThis.setTimeout>, () => void>();
  const waitHook: WaitCancelHook = {
    track(timer, resolve) {
      pendingWaits.set(timer, resolve);
      return () => {
        pendingWaits.delete(timer);
      };
    },
  };
  let disposed = false;
  let statusText = '';
  let connectVisible = false;
  let boundConnectBtn: Switch2Control | null = null;
  let boundUsb: WebUsbLike | null = null;

  const info = (message: string): void => {
    (host.console ?? console).info(message);
  };
  const byId = (id: string): Switch2Control | null => host.document?.getElementById(id) ?? null;
  const isSupported = (): boolean => Boolean(host.navigator?.usb);

  const getState = (): Switch2State => ({
    supported: isSupported(),
    status: statusText,
    connectVisible,
  });

  const emitState = (): void => {
    if (disposed || subscribers.size === 0) return;
    const snap = getState();
    for (const listener of subscribers) listener(snap);
  };

  const setStatus = (text: string): void => {
    if (disposed) return;
    statusText = text;
    const el = byId('switch2-status');
    if (el) {
      el.textContent = text;
      el.hidden = !text;
    }
    emitState();
  };

  const setConnectVisible = (visible: boolean): void => {
    if (disposed) return;
    connectVisible = visible;
    const el = byId('switch2-connect-btn');
    if (el) el.hidden = !visible;
    emitState();
  };

  const setFailure = (err: Error, hint = ''): void => {
    info(`[switch2-usb] failed: ${err.name}: ${err.message}`);
    setStatus(failureText(err.name, err.message, hint));
  };

  const pads = (): ArrayLike<ListedGamepad | null> => host.getGamepads?.() ?? host.navigator?.getGamepads?.() ?? [];

  const onGamepadConnected = (e: { readonly gamepad: ListedGamepad | null }): void => {
    if (disposed || !isPro2Gamepad(e.gamepad)) return;
    host.removeEventListener?.('gamepadconnected', onGamepadConnected);
    setStatus('Switch 2 controller ready.');
  };

  const awaitGamepad = (): void => {
    if (disposed || typeof host.addEventListener !== 'function') return;
    if (Array.from(pads()).some(isPro2Gamepad)) {
      setStatus('Switch 2 controller ready.');
      return;
    }
    host.addEventListener('gamepadconnected', onGamepadConnected);
  };

  const errLabel = (e: Error | string): string => (typeof e === 'string' ? e : `${e.name}: ${e.message}`);
  const cleanup = async (device: UsbDevice, claimed: boolean, timeoutMs: number): Promise<void> => {
    const cleanMs = Math.min(timeoutMs, 250);
    const ignore = (op: Promise<void>, label: string): Promise<void> =>
      runBoundedUsb(op, cleanMs, label).catch((t) =>
        info(`[switch2-usb] ${label}: ${errLabel(t instanceof Error ? t : String(t))}`),
      );
    if (claimed) await ignore(device.releaseInterface(INTERFACE), 'releaseInterface');
    await ignore(device.close(), 'close');
  };

  const enable = async (device: UsbDevice, opts?: EnableOptions): Promise<boolean> => {
    const { replyTimeoutMs = 150, gapMs = 50, writeTimeoutMs = DEFAULT_WRITE_TIMEOUT_MS } = opts ?? {};
    if (disposed || inFlight.has(device)) return false;
    inFlight.add(device);
    setStatus('Enabling Switch 2 controller…');
    let claimed = false;
    try {
      if (!device.opened) await runBoundedUsb(device.open(), writeTimeoutMs, 'open', waitHook);
      if (disposed) return false;
      if (device.configuration === null) {
        await runBoundedUsb(device.selectConfiguration(CONFIGURATION), writeTimeoutMs, 'selectConfiguration', waitHook);
      }
      if (disposed) return false;
      const endpoints = findEndpoints(device.configuration);
      await runBoundedUsb(device.claimInterface(INTERFACE), writeTimeoutMs, 'claimInterface', waitHook);
      claimed = true;
      if (disposed) return false;
      for (const [n, command] of SWITCH2_COMMANDS.entries()) {
        if (disposed) return false;
        const result = await runBoundedUsb(
          device.transferOut(endpoints.out, command),
          writeTimeoutMs,
          'transferOut',
          waitHook,
        );
        if (result.status !== 'ok') {
          await runBoundedUsb(device.clearHalt('out', endpoints.out), writeTimeoutMs, 'clearHalt', waitHook).catch(
            () => undefined,
          );
          throw new Error(`handshake command ${n + 1} of ${SWITCH2_COMMANDS.length}: ${result.status}`);
        }
        await replyThenGap(device, endpoints.in, replyTimeoutMs, gapMs, waitHook);
        if (disposed) return false;
      }
      if (disposed) return false;
      info('[switch2-usb] handshake sent');
      setStatus('Switch 2 controller enabled — press any button.');
      awaitGamepad();
      return true;
    } catch (thrown) {
      if (disposed) return false;
      const err = thrown instanceof Error ? thrown : new Error(String(thrown));
      setFailure(err, claimHint(err.name));
      throw thrown;
    } finally {
      await cleanup(device, claimed, writeTimeoutMs);
      inFlight.delete(device);
    }
  };

  const enableAndSync = async (device: UsbDevice): Promise<void> => {
    if (disposed) return;
    try {
      const enabled = await enable(device);
      if (!disposed && enabled) setConnectVisible(false);
    } catch {
      if (!disposed) setConnectVisible(true);
    }
  };

  const connect = async (): Promise<void> => {
    const usb = host.navigator?.usb;
    if (!usb || disposed) return;
    let device: UsbDevice;
    try {
      device = await usb.requestDevice({ filters: SWITCH2_FILTERS });
    } catch (thrown) {
      if (disposed) return;
      const err = thrown instanceof Error ? thrown : new Error(String(thrown));
      if (err.name === 'NotFoundError') setStatus('No controller selected.');
      else setFailure(err);
      return;
    }
    if (disposed) return;
    await enableAndSync(device);
  };

  const onConnectClick = (): void => {
    void connect();
  };
  const onUsbConnect = (e: UsbConnectionEvent): void => {
    if (!disposed && isSwitch2Pro(e.device)) void enableAndSync(e.device);
  };
  const onUsbDisconnect = (e: UsbConnectionEvent): void => {
    if (!disposed && isSwitch2Pro(e.device)) setStatus('');
  };

  const start = async (usb: WebUsbLike): Promise<void> => {
    if (disposed) return;
    boundUsb = usb;
    boundConnectBtn = byId('switch2-connect-btn');
    boundConnectBtn?.addEventListener('click', onConnectClick);
    usb.addEventListener('connect', onUsbConnect);
    usb.addEventListener('disconnect', onUsbDisconnect);
    let granted: readonly UsbDevice[] = [];
    try {
      granted = (await usb.getDevices()).filter(isSwitch2Pro);
    } catch (thrown) {
      const err = thrown instanceof Error ? thrown : new Error(String(thrown));
      info(`[switch2-usb] getDevices: ${err.name}: ${err.message}`);
    }
    if (disposed) return;
    setConnectVisible(granted.length === 0);
    for (const device of granted) void enableAndSync(device);
  };

  const startWhenSupported = (): void => {
    const usb = host.navigator?.usb;
    if (usb) void start(usb);
  };

  const { document } = host;
  if (document) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startWhenSupported);
    else startWhenSupported();
  }

  return {
    enable,
    isSupported,
    connect,
    getState,
    subscribe(listener: (state: Switch2State) => void): () => void {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const device of inFlight) void device.close().catch(() => undefined);
      for (const [timer, resolve] of pendingWaits) {
        globalThis.clearTimeout(timer);
        resolve();
      }
      pendingWaits.clear();
      host.document?.removeEventListener?.('DOMContentLoaded', startWhenSupported);
      boundConnectBtn?.removeEventListener?.('click', onConnectClick);
      boundUsb?.removeEventListener?.('connect', onUsbConnect);
      boundUsb?.removeEventListener?.('disconnect', onUsbDisconnect);
      host.removeEventListener?.('gamepadconnected', onGamepadConnected);
      subscribers.clear();
    },
  };
}
