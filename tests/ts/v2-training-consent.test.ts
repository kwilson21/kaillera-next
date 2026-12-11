import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { KrecHeader } from '../../shared/protocol/krec-schemas.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import {
  evaluateTrainingLifecycleAuth,
  startInputTrainingConsent,
  TRAINING_CONSENT_PATH,
  TRAINING_CONSENT_STORAGE_KEY,
  TRAINING_WITHDRAW_PATH,
  type TrainingStorageLike,
} from '../../web/play/training-consent.ts';

class FakeButton extends EventTarget {
  hidden = false;
  disabled = false;
  textContent: string | null = '';
  readonly classes = new Set<string>();
  readonly classList = {
    toggle: (token: string, force?: boolean): boolean => {
      const next = force ?? !this.classes.has(token);
      if (next) this.classes.add(token);
      else this.classes.delete(token);
      return next;
    },
  };
}

class FakeDialog extends EventTarget {
  hidden = true;
  open = false;
  returnValue = '';
  showModalCalls = 0;
  readonly classes = new Set<string>(['hidden']);
  readonly classList = {
    toggle: (token: string, force?: boolean): boolean => {
      const next = force ?? !this.classes.has(token);
      if (next) this.classes.add(token);
      else this.classes.delete(token);
      return next;
    },
  };
  showModal(): void {
    this.showModalCalls += 1;
    this.open = true;
  }
  close(val?: string): void {
    if (val !== undefined) this.returnValue = val;
    this.open = false;
    this.dispatchEvent(new Event('close'));
  }
}

class MemoryStorage implements TrainingStorageLike {
  readonly data = new Map<string, string>();
  failWrites = false;
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.failWrites) throw new Error('QuotaExceededError');
    this.data.set(key, value);
  }
}

let savedDialogDesc: PropertyDescriptor | undefined;
let savedButtonDesc: PropertyDescriptor | undefined;
let globalsPatched = false;

function installFakeDom(): void {
  if (globalsPatched) return;
  savedDialogDesc = Object.getOwnPropertyDescriptor(globalThis, 'HTMLDialogElement');
  savedButtonDesc = Object.getOwnPropertyDescriptor(globalThis, 'HTMLButtonElement');
  Object.defineProperty(globalThis, 'HTMLDialogElement', { value: FakeDialog, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'HTMLButtonElement', { value: FakeButton, configurable: true, writable: true });
  globalsPatched = true;
}

afterEach(() => {
  if (!globalsPatched) return;
  if (savedDialogDesc) Object.defineProperty(globalThis, 'HTMLDialogElement', savedDialogDesc);
  else Reflect.deleteProperty(globalThis, 'HTMLDialogElement');
  if (savedButtonDesc) Object.defineProperty(globalThis, 'HTMLButtonElement', savedButtonDesc);
  else Reflect.deleteProperty(globalThis, 'HTMLButtonElement');
  globalsPatched = false;
});

function makeHarness() {
  installFakeDom();
  const dialog = new FakeDialog();
  const setting = new FakeButton();
  const toolbar = new FakeButton();
  const status = new FakeButton();
  const map = new Map<string, FakeDialog | FakeButton>([
    [PLAY_IDS.trainingConsentDialog, dialog],
    [PLAY_IDS.trainingConsentSetting, setting],
    [PLAY_IDS.toolbarTrainingConsent, toolbar],
    [PLAY_IDS.trainingConsentStatus, status],
  ]);
  // SAFETY: test double Document supplies getElementById only.
  const doc = Object.assign(Object.create(null), {
    getElementById: (id: string) => map.get(id) ?? null,
  }) satisfies object as Document;
  return { doc, dialog, setting, toolbar, status };
}

function makeHeader(overrides: Partial<KrecHeader> = {}): KrecHeader {
  return {
    schemaVersion: 2,
    lifecycle: 'training',
    matchId: 'RM07-1',
    attemptId: 1,
    coreBuildId: 'a'.repeat(64),
    romSha256: 'b'.repeat(64),
    sessionSaveHash: null,
    delay: 2,
    playerCount: 2,
    coldBoot: true,
    allPlayersConsented: true,
    createdAtIso: '2026-12-10T16:00:00.000Z',
    ...overrides,
  };
}

describe('Stage 7 training consent & D15 lifecycle gate', () => {
  it('grants consent via GET/POST, clears standalone hidden, and gates KrecRecorder on D15', async () => {
    const h = makeHarness();
    const storage = new MemoryStorage();
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const storageEvents = new EventTarget();

    const consent = startInputTrainingConsent({
      doc: h.doc,
      noticeVersion: 2,
      storage,
      storageEventTarget: storageEvents,
      randomUuid: () => 'op-1',
      randomBytes: (len) => new Uint8Array(len).fill(0xab),
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        calls.push({ url, method: init?.method ?? 'GET', auth: headers.get('Authorization') });
        if (url === TRAINING_CONSENT_PATH && (init?.method ?? 'GET') === 'GET') {
          return new Response(
            JSON.stringify({ enabled: true, noticeVersion: 2, acceptedNoticeVersion: 0, revision: 0 }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 204 });
      },
    });

    let resumed = 0;
    assert.equal(
      consent.defer('launch-1', () => {
        resumed += 1;
      }),
      true,
    );
    assert.equal(h.dialog.open, true);
    assert.equal(h.dialog.hidden, false);
    h.dialog.close('share');
    assert.equal(h.dialog.hidden, true);
    assert.equal(resumed, 1);

    await new Promise((r) => setTimeout(r, 15));
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.auth, `Bearer ${'ab'.repeat(32)}`);
    assert.deepEqual(consent.authorization(), { receipt: 'ab'.repeat(32), revision: 1 });
    assert.equal(h.toolbar.hidden, false);

    // D15 lifecycle gates: allPlayersConsented, anyContributorWithdrawn, and lifecycle === 'training'
    assert.equal(
      consent.setRoomConsentState({ allPlayersConsented: false, anyContributorWithdrawn: false }).allowed,
      false,
    );
    assert.equal(consent.createTrainingRecorder(makeHeader()), null);
    assert.equal(
      consent.setRoomConsentState({ allPlayersConsented: true, anyContributorWithdrawn: true }).allowed,
      false,
    );
    assert.equal(consent.createTrainingRecorder(makeHeader()), null);
    assert.equal(
      consent.setRoomConsentState({ allPlayersConsented: true, anyContributorWithdrawn: false }).allowed,
      true,
    );
    assert.equal(consent.createTrainingRecorder(makeHeader({ lifecycle: 'shared' })), null);
    assert.ok(consent.createTrainingRecorder(makeHeader()) !== null);

    // Cross-tab storage revocation updates authorization() and UI immediately
    storage.setItem(
      TRAINING_CONSENT_STORAGE_KEY,
      JSON.stringify({ notice: 2, state: 'off', receipt: 'ab'.repeat(32) }),
    );
    storageEvents.dispatchEvent(Object.assign(new Event('storage'), { key: TRAINING_CONSENT_STORAGE_KEY }));
    assert.equal(consent.authorization(), undefined);
    assert.equal(h.toolbar.hidden, true);

    consent.dispose();
  });

  it('delegates to dialogHost when mounted in Play without double-attaching dialog close listeners', () => {
    const h = makeHarness();
    const storage = new MemoryStorage();
    let hostOpened = 0;
    const consent = startInputTrainingConsent({
      doc: h.doc,
      noticeVersion: 2,
      storage,
      storageEventTarget: null,
      dialogHost: {
        open: () => {
          hostOpened += 1;
          return true;
        },
        isOpen: () => false,
      },
      fetchImpl: async () =>
        new Response(JSON.stringify({ enabled: true, noticeVersion: 2, revision: 0 }), { status: 200 }),
    });

    h.setting.dispatchEvent(new Event('click'));
    assert.equal(hostOpened, 1);
    assert.equal(h.dialog.showModalCalls, 0);
    consent.dispose();
  });

  it('refuses blocked storage, rejects stale noticeVersion, detects GET noticeVersion mismatch, and aborts in-flight fetch on dispose', async () => {
    const h = makeHarness();
    const blocked = new MemoryStorage();
    blocked.failWrites = true;
    const c1 = startInputTrainingConsent({
      doc: h.doc,
      noticeVersion: 3,
      storage: blocked,
      storageEventTarget: null,
      randomUuid: () => 'op-fail',
      randomBytes: (len) => new Uint8Array(len).fill(0xcd),
    });
    c1.applyChoice('share');
    assert.equal(c1.authorization(), undefined);
    assert.match(h.status.textContent ?? '', /needs browser storage/);
    c1.dispose();

    // Stale stored noticeVersion (notice: 1 under noticeVersion: 2) grants nothing
    const staleStore = new MemoryStorage();
    staleStore.setItem(
      TRAINING_CONSENT_STORAGE_KEY,
      JSON.stringify({ notice: 1, state: 'sharing', receipt: 'cd'.repeat(32), revision: 1 }),
    );
    const c2 = startInputTrainingConsent({
      doc: h.doc,
      noticeVersion: 2,
      storage: staleStore,
      storageEventTarget: null,
    });
    assert.equal(c2.authorization(), undefined);
    c2.dispose();

    // Remote noticeVersion mismatch on GET rolls back applying -> off
    const mismatchStore = new MemoryStorage();
    const c3 = startInputTrainingConsent({
      doc: h.doc,
      noticeVersion: 2,
      storage: mismatchStore,
      storageEventTarget: null,
      randomUuid: () => 'op-mm',
      randomBytes: (len) => new Uint8Array(len).fill(0xef),
      fetchImpl: async () =>
        new Response(JSON.stringify({ enabled: true, noticeVersion: 99, revision: 0 }), { status: 200 }),
    });
    c3.applyChoice('share');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(c3.authorization(), undefined);
    assert.equal(c3.getPreference()?.state, 'off');
    c3.dispose();

    // dispose() aborts in-flight fetch signal
    let capturedSignal: AbortSignal | undefined;
    const abortStore = new MemoryStorage();
    const c4 = startInputTrainingConsent({
      doc: h.doc,
      noticeVersion: 2,
      storage: abortStore,
      storageEventTarget: null,
      randomUuid: () => 'op-abort',
      randomBytes: (len) => new Uint8Array(len).fill(0x11),
      fetchImpl: (_input, init) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      },
    });
    c4.applyChoice('share');
    assert.equal(capturedSignal?.aborted, false);
    c4.dispose();
    assert.equal(capturedSignal?.aborted, true);

    assert.equal(
      evaluateTrainingLifecycleAuth({
        authorization: undefined,
        allPlayersConsented: true,
        anyContributorWithdrawn: false,
      }).allowed,
      false,
    );
    assert.equal(TRAINING_WITHDRAW_PATH, '/api/input-training/withdraw');

    // POST 409 conflict rolls back applying -> off and updates feedback
    const conflictStore = new MemoryStorage();
    let withdrawFail = true;
    const c5 = startInputTrainingConsent({
      doc: h.doc,
      noticeVersion: 2,
      storage: conflictStore,
      storageEventTarget: null,
      randomUuid: () => 'op-409',
      randomBytes: (len) => new Uint8Array(len).fill(0x22),
      fetchImpl: async (input, init) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (u === TRAINING_WITHDRAW_PATH) return new Response(null, { status: withdrawFail ? 503 : 204 });
        return (init?.method ?? 'GET') === 'GET'
          ? new Response(
              JSON.stringify({ enabled: true, noticeVersion: 2, acceptedNoticeVersion: null, revision: 1 }),
              {
                status: 200,
              },
            )
          : new Response(null, { status: 409 });
      },
    });
    c5.applyChoice('share');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(c5.getPreference()?.state, 'off');
    assert.equal(c5.authorization(), undefined);
    assert.equal(h.toolbar.hidden, true);
    assert.match(h.status.textContent ?? '', /Could not save input sharing/);
    conflictStore.setItem(
      TRAINING_CONSENT_STORAGE_KEY,
      JSON.stringify({ notice: 2, state: 'sharing', receipt: '22'.repeat(32), revision: 2 }),
    );
    h.toolbar.dispatchEvent(new Event('click'));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(c5.getPreference()?.state, 'withdrawing');
    assert.match(h.status.textContent ?? '', /Retry to confirm withdrawal/);
    withdrawFail = false;
    h.toolbar.dispatchEvent(new Event('click'));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(c5.getPreference()?.state, 'off');

    // dispose() while dialog open does not invoke deferred callbacks or applyChoice
    let staleResume = 0;
    let authEvents = 0;
    const c6 = startInputTrainingConsent({
      doc: h.doc,
      noticeVersion: 3,
      storage: new MemoryStorage(),
      storageEventTarget: null,
      onAuthorizationChange: () => {
        authEvents += 1;
      },
    });
    assert.equal(
      c6.defer('k1', () => {
        staleResume += 1;
      }),
      true,
    );
    c6.dispose();
    assert.equal(staleResume, 0);
    assert.equal(authEvents, 0);
    assert.equal(
      c6.defer('k2', () => {}),
      false,
    );
    c5.dispose();
  });

  it('bounds requests with both timeout and disposal when AbortSignal.any or AbortSignal.timeout is missing', async () => {
    const h = makeHarness();
    const runPair = async (timeoutMs: number) => {
      const signals: AbortSignal[] = [];
      const hangFetch = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>(() => {});
      };
      const cDisp = startInputTrainingConsent({
        doc: h.doc,
        noticeVersion: 2,
        storage: new MemoryStorage(),
        storageEventTarget: null,
        requestTimeoutMs: 5_000,
        randomUuid: () => 'op-d',
        randomBytes: (n) => new Uint8Array(n).fill(0x33),
        fetchImpl: hangFetch,
      });
      cDisp.applyChoice('share');
      assert.equal(signals[0]?.aborted, false);
      cDisp.dispose();
      assert.equal(signals[0]?.aborted, true);

      const cTime = startInputTrainingConsent({
        doc: h.doc,
        noticeVersion: 2,
        storage: new MemoryStorage(),
        storageEventTarget: null,
        requestTimeoutMs: timeoutMs,
        randomUuid: () => 'op-t',
        randomBytes: (n) => new Uint8Array(n).fill(0x44),
        fetchImpl: hangFetch,
      });
      cTime.applyChoice('share');
      assert.equal(signals[1]?.aborted, false);
      await new Promise((r) => setTimeout(r, timeoutMs + 25));
      assert.equal(signals[1]?.aborted, true);
      cTime.dispose();
    };

    const anyDesc = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    const timeoutDesc = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');
    try {
      Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
      await runPair(20);
      Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true, writable: true });
      await runPair(20);
    } finally {
      if (anyDesc) Object.defineProperty(AbortSignal, 'any', anyDesc);
      if (timeoutDesc) Object.defineProperty(AbortSignal, 'timeout', timeoutDesc);
    }
  });
});
