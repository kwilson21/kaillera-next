import type { KrecHeader } from '../../shared/protocol/krec-schemas.ts';
import { z } from '../../shared/zod-jitless.ts';
import {
  captureButtonText,
  captureEnabledFrom,
  CAPTURE_STORAGE_KEY,
  captureStatusText,
  DECLINED_MATCH_STORAGE_KEY,
  shouldUploadOgPreview,
  urlForcesCaptureOff,
} from './diagnostics-model.ts';
import { PLAY_IDS } from './play-ids.ts';
import { setShown } from './shell-binder.ts';
import { startShellWait } from './shell-waits.ts';

export const DEFAULT_UPLOAD_TIMEOUT_MS = 8_000;

export interface CaptureStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface CapturePolicy {
  allowed(): boolean;
  setMatch(id: string | null): void;
  setEnabled(value: boolean): void;
  readonly forcedOff: boolean;
  readonly revision: number;
  onChange(listener: () => void): () => void;
  dispose(): void;
}

export interface CapturePolicyOptions {
  readonly doc: Document;
  readonly search: string;
  readonly isLocalDev?: boolean | undefined;
  readonly localStorage?: CaptureStorageLike | null | undefined;
  readonly sessionStorage?: CaptureStorageLike | null | undefined;
  readonly storageEventTarget?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null | undefined;
}

export function defaultWebStorage(kind: 'localStorage' | 'sessionStorage'): CaptureStorageLike | null {
  try {
    return kind === 'localStorage'
      ? typeof globalThis.localStorage !== 'undefined'
        ? globalThis.localStorage
        : null
      : typeof globalThis.sessionStorage !== 'undefined'
        ? globalThis.sessionStorage
        : null;
  } catch {
    return null;
  }
}

function asInput(el: HTMLElement | null): HTMLInputElement | null {
  return typeof HTMLInputElement !== 'undefined' && el instanceof HTMLInputElement ? el : null;
}

function asButton(el: HTMLElement | null): HTMLButtonElement | null {
  return typeof HTMLButtonElement !== 'undefined' && el instanceof HTMLButtonElement ? el : null;
}

/**
 * Pure-ESM, strict-CSP diagnostic & preview image opt-in/out policy.
 * Honors `?screenshots=off` and `?knperf=light`, cross-tab `storage` opt-out,
 * and per-match sticky opt-out (`sessionStorage`).
 */
export function startCapturePolicy(opts: CapturePolicyOptions): CapturePolicy {
  const { doc } = opts;
  const forcedOff = urlForcesCaptureOff(opts.search);
  const matchOptOut = !opts.isLocalDev;
  const localStore = opts.localStorage === undefined ? defaultWebStorage('localStorage') : opts.localStorage;
  const sessionStore = opts.sessionStorage === undefined ? defaultWebStorage('sessionStorage') : opts.sessionStorage;
  const storageEvents =
    opts.storageEventTarget === undefined
      ? typeof globalThis.addEventListener === 'function'
        ? globalThis
        : null
      : opts.storageEventTarget;

  let matchId: string | null = null;
  let declinedMatch: string | null = null;
  let enabled = true;
  try {
    enabled = captureEnabledFrom(localStore?.getItem(CAPTURE_STORAGE_KEY));
    if (matchOptOut) declinedMatch = sessionStore?.getItem(DECLINED_MATCH_STORAGE_KEY) ?? null;
  } catch {
    // Storage blocked: default enabled stands unless forcedOff.
  }

  let revision = 0;
  let disposed = false;
  const listeners = new Set<() => void>();
  const detach: Array<() => void> = [];

  const declined = (): boolean => matchId !== null && declinedMatch === matchId;
  const allowed = (): boolean => enabled && !forcedOff && !declined();
  const notify = (): void => {
    for (const fn of listeners) fn();
  };

  const declineMatch = (): boolean => {
    if (matchId === null || declined()) return false;
    declinedMatch = matchId;
    try {
      sessionStore?.setItem(DECLINED_MATCH_STORAGE_KEY, matchId);
    } catch {
      // Tab still enforces opt-out in memory.
    }
    return true;
  };

  const setMatch = (id: string | null): void => {
    if (!matchOptOut || id === matchId) return;
    const wasAllowed = allowed();
    matchId = id;
    if (!enabled) declineMatch();
    if (wasAllowed !== allowed()) revision += 1;
    notify();
  };

  const update = (value: boolean, sawOptOut = !value): void => {
    const declinedNow = sawOptOut && declineMatch();
    if (enabled === value && !declinedNow) return;
    enabled = value;
    revision += 1;
    notify();
  };

  const setEnabled = (value: boolean): void => {
    if (value && declined()) return;
    update(Boolean(value));
    try {
      localStore?.setItem(CAPTURE_STORAGE_KEY, enabled ? 'on' : 'off');
    } catch {
      // Tab choice still applies when storage is blocked.
    }
  };

  if (storageEvents) {
    const onStorage = (ev: Event): void => {
      if (!('key' in ev) || (ev.key !== CAPTURE_STORAGE_KEY && ev.key !== null)) return;
      try {
        if ('newValue' in ev && ev.newValue === 'off') revision += 1;
        const saved = captureEnabledFrom(localStore?.getItem(CAPTURE_STORAGE_KEY));
        update(saved, !saved || ('newValue' in ev && ev.newValue === 'off'));
      } catch {
        // Storage blocked.
      }
    };
    storageEvents.addEventListener('storage', onStorage);
    detach.push(() => storageEvents.removeEventListener('storage', onStorage));
  }

  const checkbox = asInput(doc.getElementById(PLAY_IDS.optDiagnosticImages));
  const button = asButton(doc.getElementById(PLAY_IDS.toolbarDiagnosticImages));
  const statusEl = doc.getElementById(PLAY_IDS.diagnosticImagesStatus);

  const refreshControls = (): void => {
    if (checkbox) {
      checkbox.checked = allowed();
      checkbox.disabled = forcedOff || declined();
    }
    if (button) {
      button.setAttribute('aria-checked', String(allowed()));
      button.disabled = forcedOff || declined();
      button.textContent =
        declined() && !forcedOff ? 'Diagnostic images: Off (enable in lobby)' : captureButtonText(allowed(), forcedOff);
    }
    if (statusEl) {
      statusEl.textContent = captureStatusText(forcedOff);
      setShown(statusEl, forcedOff);
    }
  };

  if (checkbox) {
    const onCheck = (): void => setEnabled(checkbox.checked);
    checkbox.addEventListener('change', onCheck);
    detach.push(() => checkbox.removeEventListener('change', onCheck));
  }
  if (button) {
    const onToggle = (): void => setEnabled(!allowed());
    button.addEventListener('click', onToggle);
    detach.push(() => button.removeEventListener('click', onToggle));
  }
  listeners.add(refreshControls);
  refreshControls();

  return {
    allowed,
    setMatch,
    setEnabled,
    forcedOff,
    get revision() {
      return revision;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      for (const off of detach.splice(0)) off();
    },
  };
}

function createBoundedUploadSignal(
  controllerSignal: AbortSignal,
  outerSignal: AbortSignal | undefined,
  timeoutMs: number,
) {
  const sources = outerSignal ? [outerSignal, controllerSignal] : [controllerSignal];
  if (typeof AbortSignal.timeout === 'function' && typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([...sources, AbortSignal.timeout(timeoutMs)]), cleanup: () => {} };
  }
  const ac = new AbortController();
  const cleanups: Array<() => void> = [];
  const forward = (src: AbortSignal): void => {
    if (src.aborted) {
      ac.abort(src.reason);
      return;
    }
    const onAbort = (): void => ac.abort(src.reason);
    src.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => src.removeEventListener('abort', onAbort));
  };
  for (const src of sources) forward(src);
  if (typeof AbortSignal.timeout === 'function') {
    forward(AbortSignal.timeout(timeoutMs));
  } else {
    const wait = startShellWait(
      'rom-hash-load',
      () => ac.abort(new DOMException('Upload timed out', 'TimeoutError')),
      timeoutMs,
    );
    cleanups.push(() => wait.cancel());
  }
  return {
    signal: ac.signal,
    cleanup: () => {
      for (const fn of cleanups.splice(0)) fn();
    },
  };
}

const UploadTokenResponseSchema = z.object({
  token: z.string().min(1),
  objectKey: z.string().min(1),
  retentionDays: z.number().int().min(0),
  sessionSaveKey: z.string().nullable().optional(),
  expiresAtSec: z.number().int().min(0),
});

interface MutableUploadTokenPayload {
  roomId: string;
  reconnectToken: string;
  idempotencyKey: string;
  maxBytes: number;
  hasMismatch: boolean;
  anyContributorWithdrawn: boolean;
  header: KrecHeader;
  slot?: number;
  seatGeneration?: number;
  unresolvedFlagged?: boolean;
  receiverSlot?: number;
  segment?: string;
}

export type UploadCapturePolicy = Pick<CapturePolicy, 'allowed' | 'revision'> &
  Partial<Pick<CapturePolicy, 'onChange'>>;

function bindPolicyAbort(
  policy: UploadCapturePolicy | undefined,
  startRevision: number | undefined,
  controller: AbortController,
) {
  const stillAllowed = (): boolean => !policy || (policy.allowed() && policy.revision === startRevision);
  const onPolicyChange = (): void => {
    if (!stillAllowed() && !controller.signal.aborted) {
      controller.abort(new DOMException('Capture opted out', 'AbortError'));
    }
  };
  const unsub = policy?.onChange?.(onPolicyChange);
  return {
    stillAllowed,
    detach: (): void => {
      unsub?.();
    },
  };
}

export interface UploadArtifactViaTokenOptions {
  readonly fetchImpl: typeof fetch;
  readonly roomId: string;
  readonly reconnectToken: string;
  readonly slot?: number | undefined;
  readonly seatGeneration?: number | undefined;
  readonly unresolvedFlagged?: boolean | undefined;
  readonly receiverSlot?: number | undefined;
  readonly segment?: string | undefined;
  readonly idempotencyKey: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
  readonly hasMismatch: boolean;
  readonly anyContributorWithdrawn: boolean;
  readonly header: KrecHeader;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly policy?: UploadCapturePolicy | undefined;
}

export interface UploadArtifactResult {
  readonly uploaded: boolean;
  readonly objectKey: string | null;
  readonly status: number | null;
  readonly reason: string | null;
}

/**
 * Two-step signed upload (`POST /api/v2/uploads/token` -> `PUT /api/v2/uploads/:key`)
 * with bounded `AbortSignal.timeout` (zero bare timers) and opt-out revision guards.
 */
export async function uploadArtifactViaToken(opts: UploadArtifactViaTokenOptions): Promise<UploadArtifactResult> {
  const startRevision = opts.policy?.revision;
  const controller = new AbortController();
  const guard = bindPolicyAbort(opts.policy, startRevision, controller);
  if (!guard.stillAllowed()) {
    guard.detach();
    return { uploaded: false, objectKey: null, status: null, reason: 'capture-opted-out' };
  }

  const timeoutMs = Math.max(1, opts.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS);
  const { signal, cleanup } = createBoundedUploadSignal(controller.signal, opts.signal, timeoutMs);

  const tokenBody: MutableUploadTokenPayload = {
    roomId: opts.roomId,
    reconnectToken: opts.reconnectToken,
    idempotencyKey: opts.idempotencyKey,
    maxBytes: Math.max(1, opts.bytes.byteLength),
    hasMismatch: opts.hasMismatch,
    anyContributorWithdrawn: opts.anyContributorWithdrawn,
    header: opts.header,
  };
  if (opts.slot !== undefined) tokenBody.slot = opts.slot;
  if (opts.seatGeneration !== undefined) tokenBody.seatGeneration = opts.seatGeneration;
  if (opts.unresolvedFlagged !== undefined) tokenBody.unresolvedFlagged = opts.unresolvedFlagged;
  if (opts.receiverSlot !== undefined) tokenBody.receiverSlot = opts.receiverSlot;
  if (opts.segment !== undefined) tokenBody.segment = opts.segment;

  try {
    const tokenRes = await opts.fetchImpl('/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(tokenBody),
      signal,
    });
    if (!tokenRes.ok) {
      return { uploaded: false, objectKey: null, status: tokenRes.status, reason: `token-http-${tokenRes.status}` };
    }
    const parsed = UploadTokenResponseSchema.safeParse(await tokenRes.json());
    if (!parsed.success) {
      return { uploaded: false, objectKey: null, status: tokenRes.status, reason: 'invalid-token-response' };
    }
    if (!guard.stillAllowed()) {
      controller.abort();
      return { uploaded: false, objectKey: parsed.data.objectKey, status: null, reason: 'capture-opted-out' };
    }
    const encodedKey = parsed.data.objectKey.split('/').map(encodeURIComponent).join('/');
    const putBody = new Uint8Array(opts.bytes.byteLength);
    putBody.set(opts.bytes);
    const putRes = await opts.fetchImpl(`/api/v2/uploads/${encodedKey}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${parsed.data.token}`,
        'Content-Type': opts.contentType,
      },
      body: putBody,
      signal,
    });
    if (!guard.stillAllowed()) {
      return { uploaded: false, objectKey: parsed.data.objectKey, status: null, reason: 'capture-opted-out' };
    }
    return {
      uploaded: putRes.ok,
      objectKey: parsed.data.objectKey,
      status: putRes.status,
      reason: putRes.ok ? null : `put-http-${putRes.status}`,
    };
  } catch (err) {
    return {
      uploaded: false,
      objectKey: null,
      status: null,
      reason: !guard.stillAllowed() ? 'capture-opted-out' : err instanceof Error ? err.message : 'upload-error',
    };
  } finally {
    guard.detach();
    cleanup();
  }
}

export function roomFrameUploadPath(roomId: string): string {
  return `/api/v2/rooms/${encodeURIComponent(roomId)}/frame`;
}

export interface RoomFrameUploadOptions {
  readonly fetchImpl: typeof fetch;
  readonly roomId: string;
  readonly reconnectToken: string;
  readonly bytes: Uint8Array;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly policy?: UploadCapturePolicy | undefined;
}

/**
 * Uploads a JPEG gameplay frame to `PUT /api/v2/rooms/:roomId/frame` with Bearer auth,
 * bounded `AbortSignal.timeout`, and capture opt-out revision guards.
 */
export async function uploadRoomFrame(opts: RoomFrameUploadOptions): Promise<UploadArtifactResult> {
  if (opts.bytes.byteLength === 0) return { uploaded: false, objectKey: null, status: null, reason: 'empty-frame' };
  const startRevision = opts.policy?.revision;
  const controller = new AbortController();
  const guard = bindPolicyAbort(opts.policy, startRevision, controller);
  if (!guard.stillAllowed()) {
    guard.detach();
    return { uploaded: false, objectKey: null, status: null, reason: 'capture-opted-out' };
  }

  const timeoutMs = Math.max(1, opts.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS);
  const { signal, cleanup } = createBoundedUploadSignal(controller.signal, opts.signal, timeoutMs);

  const path = roomFrameUploadPath(opts.roomId);
  const putBody = new Uint8Array(opts.bytes.byteLength);
  putBody.set(opts.bytes);
  try {
    if (!guard.stillAllowed()) {
      controller.abort();
      return { uploaded: false, objectKey: path, status: null, reason: 'capture-opted-out' };
    }
    const res = await opts.fetchImpl(path, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${opts.reconnectToken}`,
        'Content-Type': 'image/jpeg',
      },
      body: putBody,
      signal,
    });
    if (!guard.stillAllowed()) {
      return { uploaded: false, objectKey: null, status: null, reason: 'capture-opted-out' };
    }
    return {
      uploaded: res.ok,
      objectKey: res.ok ? path : null,
      status: res.status,
      reason: res.ok ? null : `frame-http-${res.status}`,
    };
  } catch (err) {
    return {
      uploaded: false,
      objectKey: null,
      status: null,
      reason: !guard.stillAllowed() ? 'capture-opted-out' : err instanceof Error ? err.message : 'upload-error',
    };
  } finally {
    guard.detach();
    cleanup();
  }
}

export interface OgPreviewUploadOptions extends RoomFrameUploadOptions {
  readonly isHost: boolean;
  readonly listed: boolean;
  readonly hasPassword: boolean;
  readonly roomCaptureAllowed?: boolean | undefined;
}

/** Uploads host OG room preview JPEG to `/api/v2/rooms/:roomId/frame` strictly when `listed && !password && captureAllowed`. */
export async function uploadOgPreview(opts: OgPreviewUploadOptions): Promise<UploadArtifactResult> {
  const captureAllowed = (opts.policy ? opts.policy.allowed() : true) && (opts.roomCaptureAllowed ?? true);
  if (
    !shouldUploadOgPreview({
      isHost: opts.isHost,
      listed: opts.listed,
      hasPassword: opts.hasPassword,
      captureAllowed,
    })
  ) {
    return { uploaded: false, objectKey: null, status: null, reason: 'og-gate-rejected' };
  }
  return uploadRoomFrame(opts);
}
