import type { KrecHeader } from '../../shared/protocol/krec-schemas.ts';
import { z } from '../../shared/zod-jitless.ts';
import { KrecRecorder } from './krec-v2.ts';
import { PLAY_IDS } from './play-ids.ts';
import { setShown } from './shell-binder.ts';
import { startShellWait } from './shell-waits.ts';

export const TRAINING_CONSENT_STORAGE_KEY = 'kn-training-consent';
export const TRAINING_CONSENT_PATH = '/api/input-training/consent';
export const TRAINING_WITHDRAW_PATH = '/api/input-training/withdraw';
export const DEFAULT_TRAINING_REQUEST_TIMEOUT_MS = 4_000;

const ReceiptSchema = z.string().regex(/^[a-f0-9]{64}$/);
const RevisionSchema = z.number().int().min(0);

export const TrainingPreferenceSchema = z
  .object({
    notice: RevisionSchema,
    state: z.enum(['off', 'applying', 'sharing', 'withdrawing']),
    receipt: ReceiptSchema.optional(),
    operation: z.string().optional(),
    revision: RevisionSchema.optional(),
  })
  .strict();

export const RemoteConsentStatusSchema = z.object({
  enabled: z.boolean(),
  noticeVersion: RevisionSchema,
  acceptedNoticeVersion: RevisionSchema.nullable().optional(),
  revision: RevisionSchema,
});

export type TrainingPreference = z.infer<typeof TrainingPreferenceSchema>;
export type RemoteConsentStatus = z.infer<typeof RemoteConsentStatusSchema>;

export interface TrainingAuthorization {
  readonly receipt: string;
  readonly revision: number;
}

export interface TrainingStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface TrainingDialogHost {
  open(): boolean;
  isOpen?: (() => boolean) | undefined;
}

export interface TrainingConsentOptions {
  readonly doc: Document;
  readonly noticeVersion: number;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly storage?: TrainingStorageLike | null | undefined;
  readonly randomUuid?: (() => string) | undefined;
  readonly randomBytes?: ((length: number) => Uint8Array) | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly storageEventTarget?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null | undefined;
  readonly dialogHost?: TrainingDialogHost | undefined;
  readonly onAuthorizationChange?: ((auth: TrainingAuthorization | undefined) => void) | undefined;
}

export interface TrainingLifecycleGateInput {
  readonly authorization: TrainingAuthorization | undefined;
  readonly allPlayersConsented: boolean;
  readonly anyContributorWithdrawn: boolean;
}

export interface TrainingLifecycleGateVerdict {
  readonly allowed: boolean;
  readonly reason: string | null;
}

export interface TrainingConsentHandle {
  authorization(): TrainingAuthorization | undefined;
  getPreference(): TrainingPreference | null;
  setRoomConsentState(state: {
    readonly allPlayersConsented: boolean;
    readonly anyContributorWithdrawn: boolean;
  }): TrainingLifecycleGateVerdict;
  isTrainingAuthorized(): boolean;
  createTrainingRecorder(header: KrecHeader): KrecRecorder | null;
  applyChoice(choice: 'share' | 'decline'): void;
  defer(key: string, resume: () => void): boolean;
  dispose(): void;
}

/** Verifies D15 training lifecycle authorization: local consent grant + all players consented + zero withdrawals. */
export function evaluateTrainingLifecycleAuth(input: TrainingLifecycleGateInput): TrainingLifecycleGateVerdict {
  if (!input.authorization) {
    return { allowed: false, reason: 'Local player has not granted active input-training consent.' };
  }
  if (!input.allPlayersConsented) {
    return { allowed: false, reason: 'Training capture requires allPlayersConsented=true (D15).' };
  }
  if (input.anyContributorWithdrawn) {
    return { allowed: false, reason: 'A contributor withdrew consent; training capture halted (D15).' };
  }
  return { allowed: true, reason: null };
}

function defaultStorage(): TrainingStorageLike | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function asButton(el: HTMLElement | null): HTMLButtonElement | null {
  return typeof HTMLButtonElement !== 'undefined' && el instanceof HTMLButtonElement ? el : null;
}

function asDialog(el: HTMLElement | null): HTMLDialogElement | null {
  return typeof HTMLDialogElement !== 'undefined' && el instanceof HTMLDialogElement ? el : null;
}

function decodePreference(raw: string | null): TrainingPreference | null {
  if (!raw) return null;
  try {
    const parsed = TrainingPreferenceSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function createBoundedRequestSignal(lifecycleSignal: AbortSignal, timeoutMs: number) {
  if (typeof AbortSignal.timeout === 'function' && typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([lifecycleSignal, AbortSignal.timeout(timeoutMs)]), cleanup: () => {} };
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
  forward(lifecycleSignal);
  if (typeof AbortSignal.timeout === 'function') {
    forward(AbortSignal.timeout(timeoutMs));
  } else {
    const wait = startShellWait(
      'site-meta-fetch',
      () => ac.abort(new DOMException('Request timed out', 'TimeoutError')),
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

/**
 * Pure-ESM, strict-CSP Input Training Consent controller (ported from `web/src/play/training-consent.ts`):
 * - Zero `window.*`, zero `.style.*`, zero bare timers, sole `setShown` visibility
 * - Persistent consent receipt verification with safe memory fallback
 * - Bounded `AbortController` fetches for `/api/input-training/consent` and `/api/input-training/withdraw`
 * - Enforces D15 `allPlayersConsented` + contributor withdrawal re-check before constructing `KrecRecorder`
 */
export function startInputTrainingConsent(opts: TrainingConsentOptions): TrainingConsentHandle {
  const { doc, noticeVersion } = opts;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  const timeoutMs = Math.max(1, opts.requestTimeoutMs ?? DEFAULT_TRAINING_REQUEST_TIMEOUT_MS);
  const storageEvents =
    opts.storageEventTarget === undefined
      ? typeof globalThis.addEventListener === 'function'
        ? globalThis
        : null
      : opts.storageEventTarget;

  const dialog = asDialog(doc.getElementById(PLAY_IDS.trainingConsentDialog));
  const setting = asButton(doc.getElementById(PLAY_IDS.trainingConsentSetting));
  const toolbar = asButton(doc.getElementById(PLAY_IDS.toolbarTrainingConsent));
  const feedback = doc.getElementById(PLAY_IDS.trainingConsentStatus);

  const deferred = new Map<string, () => void>();
  const lifecycleAbort = new AbortController();
  let disposed = false;
  let local: TrainingPreference | null = null;
  let storageFailed = false;
  let grant: TrainingAuthorization | undefined;
  let roomConsent = { allPlayersConsented: false, anyContributorWithdrawn: false };

  const read = (): TrainingPreference | null => {
    if (storageFailed || !storage) return local;
    try {
      return decodePreference(storage.getItem(TRAINING_CONSENT_STORAGE_KEY));
    } catch {
      return local;
    }
  };

  const render = (): void => {
    if (disposed) return;
    const preference = read();
    const state = preference?.state;
    const prevGrant = grant;
    grant =
      noticeVersion > 0 &&
      preference?.notice === noticeVersion &&
      state === 'sharing' &&
      preference.receipt !== undefined &&
      preference.revision !== undefined &&
      preference.revision >= 1
        ? { receipt: preference.receipt, revision: preference.revision }
        : undefined;

    const canStop = state === 'sharing' || state === 'applying' || state === 'withdrawing';
    const stopLabel = state === 'withdrawing' ? 'Retry stopping input sharing' : 'Stop sharing match inputs';
    if (setting) {
      setShown(setting, noticeVersion > 0 || canStop);
      setting.textContent = canStop ? stopLabel : 'Share match inputs…';
    }
    if (toolbar) {
      setShown(toolbar, canStop);
      toolbar.textContent = stopLabel;
    }
    if (prevGrant?.receipt !== grant?.receipt || prevGrant?.revision !== grant?.revision) {
      opts.onAuthorizationChange?.(grant);
    }
  };

  const remember = (preference: TrainingPreference): void => {
    local = preference;
    if (storage) {
      try {
        storage.setItem(TRAINING_CONSENT_STORAGE_KEY, JSON.stringify(preference));
      } catch {
        storageFailed = true;
      }
    }
    render();
  };

  const tell = (text: string): void => {
    if (disposed || !feedback) return;
    feedback.textContent = text;
    setShown(feedback, text !== '');
  };

  const request = async (
    path: string,
    receipt: string,
    body?: { readonly noticeVersion: number; readonly expectedRevision: number },
    method: 'GET' | 'POST' = 'GET',
  ): Promise<RemoteConsentStatus | null> => {
    if (!fetchImpl) throw new Error('Fetch unavailable');
    const headers = new Headers({ Authorization: `Bearer ${receipt}` });
    if (body) headers.set('Content-Type', 'application/json');
    const { signal, cleanup } = createBoundedRequestSignal(lifecycleAbort.signal, timeoutMs);
    try {
      const response = await fetchImpl(path, {
        method,
        headers,
        body: body ? JSON.stringify(body) : null,
        signal,
      });
      if (!response.ok) throw new Error(`Input sharing request failed (${response.status})`);
      if (method !== 'GET') return null;
      const parsed = RemoteConsentStatusSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error('Invalid input sharing response');
      return parsed.data;
    } finally {
      cleanup();
    }
  };

  const newOperationId = (): string | undefined => {
    if (opts.randomUuid) return opts.randomUuid();
    return globalThis.crypto?.randomUUID?.();
  };

  const newReceipt = (): string | null => {
    const bytes = opts.randomBytes
      ? opts.randomBytes(32)
      : typeof globalThis.crypto?.getRandomValues === 'function'
        ? globalThis.crypto.getRandomValues(new Uint8Array(32))
        : null;
    if (!bytes) return null;
    let hex = '';
    for (let i = 0; i < bytes.byteLength; i += 1) {
      hex += (bytes[i] ?? 0).toString(16).padStart(2, '0');
    }
    return hex;
  };

  const withdraw = (): void => {
    if (disposed) return;
    const preference = read();
    const id = newOperationId();
    if (!preference?.receipt || !id) {
      remember({ notice: noticeVersion, state: 'off' });
      return;
    }
    const receipt = preference.receipt;
    const notice = noticeVersion || preference.notice;
    remember({ notice, state: 'withdrawing', receipt, operation: id });
    tell('');
    void request(TRAINING_WITHDRAW_PATH, receipt, undefined, 'POST').then(
      () => {
        if (!disposed && read()?.operation === id) remember({ notice, state: 'off', receipt });
      },
      () => {
        if (!disposed && read()?.operation === id) {
          tell('Sharing is off here. Retry to confirm withdrawal with the server.');
        }
      },
    );
  };

  const share = (): void => {
    if (disposed) return;
    const preference = read();
    if (preference?.state === 'withdrawing') return;
    const id = newOperationId();
    const receipt = preference?.receipt ?? newReceipt();
    if (!id || !receipt) {
      remember({ notice: noticeVersion, state: 'off' });
      return;
    }
    const applying: TrainingPreference = { notice: noticeVersion, state: 'applying', receipt, operation: id };
    remember(applying);
    // Require real persistent storage for the withdrawal receipt so private/restricted sessions don't lose revocation.
    try {
      if (!storage || storage.getItem(TRAINING_CONSENT_STORAGE_KEY) !== JSON.stringify(applying)) {
        throw new Error('Consent receipt was not saved');
      }
    } catch {
      remember(
        preference?.receipt
          ? { notice: noticeVersion, state: 'off', receipt: preference.receipt }
          : { notice: noticeVersion, state: 'off' },
      );
      tell('Input sharing needs browser storage for your consent receipt. You can keep playing.');
      return;
    }
    tell('');
    void (async () => {
      const remote = await request(TRAINING_CONSENT_PATH, receipt);
      if (!remote?.enabled || remote.noticeVersion !== noticeVersion) {
        throw new Error('Input sharing notice has changed');
      }
      if (disposed || read()?.operation !== id) return;
      await request(TRAINING_CONSENT_PATH, receipt, { noticeVersion, expectedRevision: remote.revision }, 'POST');
      if (!disposed && read()?.operation === id) {
        remember({ notice: noticeVersion, state: 'sharing', receipt, revision: remote.revision + 1 });
      }
    })().catch(() => {
      if (disposed || read()?.operation !== id) return;
      remember({ notice: noticeVersion, state: 'off', receipt });
      tell('Could not save input sharing. You can keep playing.');
    });
  };

  const applyChoice = (choice: 'share' | 'decline'): void => {
    if (disposed) return;
    const old = read();
    if (choice === 'share') share();
    else if (old?.state === 'sharing' || old?.state === 'applying') withdraw();
    else if (old?.state !== 'withdrawing') {
      remember(
        old?.receipt
          ? { notice: noticeVersion, state: 'off', receipt: old.receipt }
          : { notice: noticeVersion, state: 'off' },
      );
    }
    const next = [...deferred.values()];
    deferred.clear();
    for (const resume of next) resume();
  };

  const isDialogOpen = (): boolean => (opts.dialogHost ? (opts.dialogHost.isOpen?.() ?? false) : Boolean(dialog?.open));

  const ask = (): boolean => {
    if (disposed || noticeVersion <= 0) return false;
    if (opts.dialogHost) return opts.dialogHost.open();
    if (!dialog) return false;
    if (dialog.open) return true;
    dialog.returnValue = 'decline';
    setShown(dialog, true);
    try {
      dialog.showModal();
      return true;
    } catch {
      setShown(dialog, false);
      return false;
    }
  };

  const detach: Array<() => void> = [];
  if (dialog && !opts.dialogHost) {
    const onDialogClose = (): void => {
      if (disposed) return;
      const choice = dialog.returnValue === 'share' ? 'share' : 'decline';
      setShown(dialog, false);
      applyChoice(choice);
    };
    dialog.addEventListener('close', onDialogClose);
    detach.push(() => dialog.removeEventListener('close', onDialogClose));
  }
  if (setting) {
    const onSettingClick = (): void => {
      if (disposed) return;
      const state = read()?.state;
      if (state === 'sharing' || state === 'applying' || state === 'withdrawing') withdraw();
      else ask();
    };
    setting.addEventListener('click', onSettingClick);
    detach.push(() => setting.removeEventListener('click', onSettingClick));
  }
  if (toolbar) {
    const onToolbarClick = (): void => {
      if (!disposed) withdraw();
    };
    toolbar.addEventListener('click', onToolbarClick);
    detach.push(() => toolbar.removeEventListener('click', onToolbarClick));
  }
  if (storageEvents) {
    const onStorage = (ev: Event): void => {
      if (disposed) return;
      if ('key' in ev && ev.key !== TRAINING_CONSENT_STORAGE_KEY && ev.key !== null) return;
      render();
    };
    storageEvents.addEventListener('storage', onStorage);
    detach.push(() => storageEvents.removeEventListener('storage', onStorage));
  }

  render();
  if (read()?.state === 'withdrawing') withdraw();

  return {
    authorization: () => grant,
    getPreference: read,
    setRoomConsentState(state) {
      roomConsent = {
        allPlayersConsented: state.allPlayersConsented,
        anyContributorWithdrawn: state.anyContributorWithdrawn,
      };
      return evaluateTrainingLifecycleAuth({
        authorization: grant,
        allPlayersConsented: roomConsent.allPlayersConsented,
        anyContributorWithdrawn: roomConsent.anyContributorWithdrawn,
      });
    },
    isTrainingAuthorized(): boolean {
      return evaluateTrainingLifecycleAuth({
        authorization: grant,
        allPlayersConsented: roomConsent.allPlayersConsented,
        anyContributorWithdrawn: roomConsent.anyContributorWithdrawn,
      }).allowed;
    },
    createTrainingRecorder(header: KrecHeader): KrecRecorder | null {
      const verdict = evaluateTrainingLifecycleAuth({
        authorization: grant,
        allPlayersConsented: roomConsent.allPlayersConsented,
        anyContributorWithdrawn: roomConsent.anyContributorWithdrawn,
      });
      if (!verdict.allowed || header.lifecycle !== 'training' || !header.allPlayersConsented) {
        return null;
      }
      return new KrecRecorder(header);
    },
    applyChoice,
    defer(key: string, resume: () => void): boolean {
      if (disposed) return false;
      if (!isDialogOpen() && (local?.notice === noticeVersion || read()?.notice === noticeVersion)) return false;
      if (!ask()) return false;
      deferred.set(key, resume);
      return true;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      lifecycleAbort.abort();
      deferred.clear();
      for (const off of detach.splice(0)) off();
      if (!opts.dialogHost && dialog?.open) {
        dialog.close?.();
        setShown(dialog, false);
      }
    },
  };
}
