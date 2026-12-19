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

import {
  claimHint,
  DEFAULT_WRITE_TIMEOUT_MS,
  failureText,
  findEndpoints,
  isPro2Gamepad,
  isSwitch2Pro,
  replyThenGap,
  runBoundedUsb,
  SWITCH2_COMMANDS,
  SWITCH2_CONFIGURATION,
  SWITCH2_FILTERS,
  SWITCH2_INTERFACE,
  SWITCH2_PRODUCT_IDS,
  SWITCH2_VENDOR_ID,
  type UsbConfiguration,
  type UsbDevice,
  type UsbEndpoint,
  type UsbEndpoints,
  type UsbTransferInResult,
  type WaitCancelHook,
} from './switch2-usb-protocol.ts';

export {
  claimHint,
  failureText,
  findEndpoints,
  isPro2Gamepad,
  isSwitch2Pro,
  replyThenGap,
  SWITCH2_COMMANDS,
  SWITCH2_FILTERS,
  SWITCH2_PRODUCT_IDS,
  SWITCH2_VENDOR_ID,
  type UsbConfiguration,
  type UsbDevice,
  type UsbEndpoint,
  type UsbEndpoints,
  type UsbTransferInResult,
  type WaitCancelHook,
};

export const SWITCH2_ENABLED_STATUS = 'Switch 2 controller enabled — press any button.';
export const SWITCH2_READY_STATUS = 'Switch 2 controller ready.';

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
  readonly noteGamepadReady: () => void;
  readonly noteGamepadDisconnected: () => void;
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
  readonly connected?: boolean | undefined;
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
  readonly visibilityState?: string | undefined;
  getElementById(id: string): Switch2Control | null;
  addEventListener(type: 'DOMContentLoaded' | 'visibilitychange', listener: () => void): void;
  removeEventListener?(type: 'DOMContentLoaded' | 'visibilitychange', listener: () => void): void;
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
  let rechecking = false;
  let statusText = '';
  let connectVisible = false;
  let boundConnectBtn: Switch2Control | null = null;
  let boundUsb: WebUsbLike | null = null;
  let boundVisibilityDoc: Switch2DocumentLike | null = null;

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

  const applyStatus = (text: string): void => {
    statusText = text;
    const el = byId('switch2-status');
    if (el) {
      el.textContent = text;
      el.hidden = !text;
    }
  };

  const applyConnectVisible = (visible: boolean): void => {
    connectVisible = visible;
    const el = byId('switch2-connect-btn');
    if (el) el.hidden = !visible;
  };

  const setStatus = (text: string): void => {
    if (disposed) return;
    applyStatus(text);
    emitState();
  };

  const setConnectVisible = (visible: boolean): void => {
    if (disposed) return;
    applyConnectVisible(visible);
    emitState();
  };

  const setFailure = (err: Error, hint = ''): void => {
    info(`[switch2-usb] failed: ${err.name}: ${err.message}`);
    setStatus(failureText(err.name, err.message, hint));
  };

  const pads = (): ArrayLike<ListedGamepad | null> => host.getGamepads?.() ?? host.navigator?.getGamepads?.() ?? [];

  const hasPro2Gamepad = (): boolean => {
    try {
      return Array.from(pads()).some((gp) => Boolean(gp && gp.connected !== false && isPro2Gamepad(gp)));
    } catch {
      return false;
    }
  };

  const setReady = (): void => {
    host.removeEventListener?.('gamepadconnected', onGamepadConnected);
    applyStatus(SWITCH2_READY_STATUS);
    applyConnectVisible(false);
    emitState();
  };

  const noteGamepadReady = (): void => {
    if (disposed) return;
    host.removeEventListener?.('gamepadconnected', onGamepadConnected);
    const shouldUpdateStatus = statusText !== SWITCH2_READY_STATUS && (statusText.length > 0 || connectVisible);
    if (!shouldUpdateStatus && !connectVisible) return;
    setReady();
  };

  const noteGamepadDisconnected = (): void => {
    if (disposed || statusText !== SWITCH2_READY_STATUS || hasPro2Gamepad()) return;
    host.removeEventListener?.('gamepadconnected', onGamepadConnected);
    applyStatus('');
    applyConnectVisible(true);
    emitState();
  };

  const onGamepadConnected = (e: { readonly gamepad: ListedGamepad | null }): void => {
    if (disposed || !e.gamepad || e.gamepad.connected === false || !isPro2Gamepad(e.gamepad)) return;
    setReady();
  };

  const awaitGamepad = (): void => {
    if (disposed || typeof host.addEventListener !== 'function') return;
    if (hasPro2Gamepad()) {
      setReady();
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
    if (claimed) await ignore(device.releaseInterface(SWITCH2_INTERFACE), 'releaseInterface');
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
        await runBoundedUsb(
          device.selectConfiguration(SWITCH2_CONFIGURATION),
          writeTimeoutMs,
          'selectConfiguration',
          waitHook,
        );
      }
      if (disposed) return false;
      const endpoints = findEndpoints(device.configuration);
      await runBoundedUsb(device.claimInterface(SWITCH2_INTERFACE), writeTimeoutMs, 'claimInterface', waitHook);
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
      if (hasPro2Gamepad()) {
        setReady();
      } else {
        applyStatus(SWITCH2_ENABLED_STATUS);
        applyConnectVisible(false);
        emitState();
        awaitGamepad();
      }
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
    if (!disposed && isSwitch2Pro(e.device)) {
      host.removeEventListener?.('gamepadconnected', onGamepadConnected);
      applyStatus('');
      applyConnectVisible(true);
      emitState();
    }
  };

  const recheckGranted = async (): Promise<void> => {
    const usb = boundUsb;
    if (!usb || disposed || rechecking || inFlight.size > 0 || hasPro2Gamepad()) return;
    if (statusText === SWITCH2_ENABLED_STATUS || statusText === SWITCH2_READY_STATUS) return;
    rechecking = true;
    try {
      const granted = (await usb.getDevices()).filter(isSwitch2Pro);
      if (disposed) return;
      for (const device of granted) void enableAndSync(device);
    } catch (thrown) {
      const err = thrown instanceof Error ? thrown : new Error(String(thrown));
      info(`[switch2-usb] getDevices: ${err.name}: ${err.message}`);
    } finally {
      rechecking = false;
    }
  };

  const onVisibilityChange = (): void => {
    if (host.document?.visibilityState === 'visible') void recheckGranted();
  };

  const start = async (usb: WebUsbLike): Promise<void> => {
    if (disposed) return;
    boundUsb = usb;
    boundConnectBtn = byId('switch2-connect-btn');
    boundConnectBtn?.addEventListener('click', onConnectClick);
    usb.addEventListener('connect', onUsbConnect);
    usb.addEventListener('disconnect', onUsbDisconnect);
    if (host.document) {
      boundVisibilityDoc = host.document;
      boundVisibilityDoc.addEventListener('visibilitychange', onVisibilityChange);
    }
    let granted: readonly UsbDevice[] = [];
    try {
      granted = (await usb.getDevices()).filter(isSwitch2Pro);
    } catch (thrown) {
      const err = thrown instanceof Error ? thrown : new Error(String(thrown));
      info(`[switch2-usb] getDevices: ${err.name}: ${err.message}`);
    }
    if (disposed) return;
    if (granted.length > 0) setConnectVisible(false);
    else if (inFlight.size === 0 && statusText !== SWITCH2_ENABLED_STATUS && statusText !== SWITCH2_READY_STATUS) {
      setConnectVisible(true);
    }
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
    noteGamepadReady,
    noteGamepadDisconnected,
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
      boundVisibilityDoc?.removeEventListener?.('visibilitychange', onVisibilityChange);
      boundConnectBtn?.removeEventListener?.('click', onConnectClick);
      boundUsb?.removeEventListener?.('connect', onUsbConnect);
      boundUsb?.removeEventListener?.('disconnect', onUsbDisconnect);
      host.removeEventListener?.('gamepadconnected', onGamepadConnected);
      subscribers.clear();
    },
  };
}
