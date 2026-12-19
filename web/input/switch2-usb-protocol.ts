/**
 * Pure protocol constants, USB endpoint helpers, and bounded transfer utils
 * for the Nintendo Switch 2 Pro Controller (USB-C) WebUSB handshake.
 *
 * Pure ESM, zero DOM, zero window globals, zero explicit `any`.
 */

export const SWITCH2_VENDOR_ID = 0x057e;
export const SWITCH2_PRODUCT_IDS: readonly number[] = [0x2069];
export const SWITCH2_FILTERS = SWITCH2_PRODUCT_IDS.map((productId) => ({ vendorId: SWITCH2_VENDOR_ID, productId }));

export const SWITCH2_CONFIGURATION = 1;
export const SWITCH2_INTERFACE = 1; // vendor-specific (class 255); interface 0 is HID and stays with the OS
export const DEFAULT_WRITE_TIMEOUT_MS = 1000;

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

export interface UsbEndpoints {
  readonly out: number;
  readonly in: number | undefined;
}

export interface WaitCancelHook {
  track(timer: ReturnType<typeof globalThis.setTimeout>, resolve: () => void): () => void;
}

const CLAIM_HINT =
  'Another app may be using the controller — quit it and replug. On Windows the WinUSB driver may be needed, and on Linux a udev rule.';
const CLAIM_ERRORS: readonly string[] = ['SecurityError', 'NetworkError', 'InvalidStateError'];

export function isSwitch2Pro(device: { readonly vendorId: number; readonly productId: number }): boolean {
  return device.vendorId === SWITCH2_VENDOR_ID && SWITCH2_PRODUCT_IDS.includes(device.productId);
}

export function findEndpoints(configuration: UsbConfiguration | null | undefined): UsbEndpoints {
  const iface = configuration?.interfaces.find((i) => i.interfaceNumber === SWITCH2_INTERFACE);
  if (!iface) throw new Error(`USB interface ${SWITCH2_INTERFACE} not found`);
  const endpoints = iface.alternates[0]?.endpoints ?? [];
  const out = endpoints.find((e) => e.type === 'bulk' && e.direction === 'out');
  const inbound = endpoints.find((e) => e.type === 'bulk' && e.direction === 'in');
  if (!out) throw new Error(`USB interface ${SWITCH2_INTERFACE} has no bulk OUT endpoint`);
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

const waitMs = (ms: number, hook?: WaitCancelHook): Promise<void> =>
  new Promise((resolve) => {
    let untrack: (() => void) | undefined;
    const timer = globalThis.setTimeout(() => {
      untrack?.();
      resolve();
    }, ms);
    untrack = hook?.track(timer, resolve);
  });

export function runBoundedUsb<T>(op: Promise<T>, ms: number, label: string, hook?: WaitCancelHook): Promise<T> {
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
