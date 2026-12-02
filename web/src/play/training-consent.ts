import { makeOptionDecoder, s, type Infer } from '../wire.ts';
import type { TrainingAuthorization } from './training-capture.ts';

const KEY = 'kn-training-consent';
const CONSENT = '/api/input-training/consent';
const WITHDRAW = '/api/input-training/withdraw';
const REQUEST_TIMEOUT_MS = 4000;

const Receipt = s.string({ pattern: /^[a-f0-9]{64}$/ });
const Revision = s.int({ min: 0 });
const Preference = s.struct({
  notice: Revision,
  state: s.literal('off', 'applying', 'sharing', 'withdrawing'),
  receipt: s.optional(Receipt),
  operation: s.optional(s.string()),
  revision: s.optional(Revision),
});
const Remote = s.struct({ enabled: s.boolean, noticeVersion: Revision, revision: Revision });
const decodePreference = makeOptionDecoder(Preference);
const decodeRemote = makeOptionDecoder(Remote);
type Preference = Infer<typeof Preference>;
type Remote = Infer<typeof Remote>;
type GrantChoice = { noticeVersion: number; expectedRevision: number };

type Host = Pick<Window, 'document' | 'KNStorage' | 'localStorage' | 'fetch' | 'crypto' | 'addEventListener'>;

/** The dialog holds only launch callbacks. Room reconciliation continues while it is open. */
export function startInputTrainingConsent(host: Host, noticeVersion: number) {
  const dialog = host.document.querySelector<HTMLDialogElement>('#training-consent-dialog');
  const setting = host.document.querySelector<HTMLButtonElement>('#training-consent-setting');
  const toolbar = host.document.querySelector<HTMLButtonElement>('#toolbar-training-consent');
  const feedback = host.document.querySelector<HTMLElement>('#training-consent-status');
  const deferred = new Map<string, () => void>();
  let local: Preference | null = null;
  let storageFailed = false;
  let grant: TrainingAuthorization | undefined;

  const read = (): Preference | null => {
    if (storageFailed || !host.KNStorage) return local;
    try {
      const saved = host.KNStorage.get('localStorage', KEY);
      return saved ? decodePreference(JSON.parse(saved)) : null;
    } catch {
      return null;
    }
  };

  const render = () => {
    const preference = read();
    const state = preference?.state;
    grant =
      noticeVersion > 0 &&
      preference?.notice === noticeVersion &&
      state === 'sharing' &&
      preference.receipt &&
      preference.revision
        ? { receipt: preference.receipt, revision: preference.revision }
        : undefined;
    const canStop = state === 'sharing' || state === 'applying' || state === 'withdrawing';
    const stop = state === 'withdrawing' ? 'Retry stopping input sharing' : 'Stop sharing match inputs';
    if (setting) {
      setting.hidden = noticeVersion <= 0 && !canStop;
      setting.textContent = canStop ? stop : 'Share match inputs…';
    }
    if (toolbar) {
      toolbar.hidden = !canStop;
      toolbar.textContent = stop;
    }
  };

  const remember = (preference: Preference) => {
    local = preference;
    try {
      host.KNStorage?.set('localStorage', KEY, JSON.stringify(preference));
    } catch {
      storageFailed = true;
    }
    render();
  };

  const tell = (text: string) => {
    if (!feedback) return;
    feedback.textContent = text;
    feedback.hidden = text === '';
  };

  const request = async (
    path: string,
    receipt: string,
    body?: GrantChoice,
    method: 'GET' | 'POST' = 'GET',
  ): Promise<Remote | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const headers = new Headers({ Authorization: `Bearer ${receipt}` });
      if (body) headers.set('Content-Type', 'application/json');
      const response = await host.fetch(path, {
        method,
        headers,
        body: body ? JSON.stringify(body) : null,
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('Input sharing request failed');
      if (method !== 'GET') return null;
      const decoded = decodeRemote(await response.json());
      if (!decoded) throw new Error('Invalid input sharing response');
      return decoded;
    } finally {
      clearTimeout(timer);
    }
  };

  const operation = () => host.crypto?.randomUUID?.();
  const newReceipt = () =>
    Array.from(host.crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');

  const withdraw = (): void => {
    const preference = read();
    const id = operation();
    if (!preference?.receipt || !id) {
      remember({ notice: noticeVersion, state: 'off' });
      return;
    }
    const receipt = preference.receipt;
    const notice = noticeVersion || preference.notice;
    remember({ notice, state: 'withdrawing', receipt, operation: id });
    tell('');
    void request(WITHDRAW, receipt, undefined, 'POST').then(
      () => {
        if (read()?.operation === id) remember({ notice, state: 'off', receipt });
      },
      () => {
        if (read()?.operation === id) tell('Sharing is off here. Retry to confirm withdrawal with the server.');
      },
    );
  };

  const share = (): void => {
    const preference = read();
    if (preference?.state === 'withdrawing') return;
    const id = operation();
    if (!id) {
      remember({ notice: noticeVersion, state: 'off' });
      return;
    }
    const receipt = preference?.receipt ?? newReceipt();
    const applying: Preference = { notice: noticeVersion, state: 'applying', receipt, operation: id };
    remember(applying);
    // Keep a withdrawal credential across reloads even when SafeStorage has
    // to fall back to page memory in a private or restricted browser.
    try {
      if (host.localStorage.getItem(KEY) !== JSON.stringify(applying)) throw new Error('Consent receipt was not saved');
    } catch {
      remember({ notice: noticeVersion, state: 'off', receipt: preference?.receipt });
      tell('Input sharing needs browser storage for your consent receipt. You can keep playing.');
      return;
    }
    tell('');
    void (async () => {
      const remote = await request(CONSENT, receipt);
      if (!remote?.enabled || remote.noticeVersion !== noticeVersion) {
        throw new Error('Input sharing notice has changed');
      }
      if (read()?.operation !== id) return;
      await request(CONSENT, receipt, { noticeVersion, expectedRevision: remote.revision }, 'POST');
      if (read()?.operation === id) {
        remember({ notice: noticeVersion, state: 'sharing', receipt, revision: remote.revision + 1 });
      }
    })().catch(() => {
      if (read()?.operation !== id) return;
      remember({ notice: noticeVersion, state: 'off', receipt });
      tell('Could not save input sharing. You can keep playing.');
    });
  };

  const ask = () => {
    if (!dialog || noticeVersion <= 0) return false;
    if (dialog.open) return true;
    dialog.returnValue = 'decline';
    try {
      dialog.showModal();
      return true;
    } catch {
      return false;
    }
  };

  dialog?.addEventListener('close', () => {
    const old = read();
    if (dialog.returnValue === 'share') share();
    else if (old?.state === 'sharing' || old?.state === 'applying') withdraw();
    else if (old?.state !== 'withdrawing') remember({ notice: noticeVersion, state: 'off', receipt: old?.receipt });
    const next = [...deferred.values()];
    deferred.clear();
    for (const resume of next) resume();
  });
  setting?.addEventListener('click', () => {
    const state = read()?.state;
    if (state === 'sharing' || state === 'applying' || state === 'withdrawing') withdraw();
    else ask();
  });
  toolbar?.addEventListener('click', withdraw);
  host.addEventListener('storage', (event) => {
    if (event.key === KEY || event.key === null) render();
  });
  render();
  if (read()?.state === 'withdrawing') withdraw();

  return {
    authorization: () => grant,
    /** Replace an older wait at the same entry point. The caller checks its launch is still current. */
    defer(key: string, resume: () => void): boolean {
      if (!dialog?.open && (local?.notice === noticeVersion || read()?.notice === noticeVersion)) return false;
      if (!ask()) return false;
      deferred.set(key, resume);
      return true;
    },
  };
}
