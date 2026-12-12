import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { KrecHeader } from '../../shared/protocol/krec-schemas.ts';
import {
  roomFrameUploadPath,
  startCapturePolicy,
  uploadArtifactViaToken,
  uploadOgPreview,
  uploadRoomFrame,
  type CaptureStorageLike,
} from '../../web/play/diagnostics-capture.ts';
import {
  CAPTURE_STORAGE_KEY,
  diagnosticOptions,
  hashPixels,
  measureCanvasHealth,
  screenshotCrop,
  shouldUploadOgPreview,
} from '../../web/play/diagnostics-model.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';

class FakeElement extends EventTarget {
  hidden = false;
  disabled = false;
  checked = false;
  textContent: string | null = '';
  readonly classes = new Set<string>();
  readonly attrs = new Map<string, string>();
  readonly classList = {
    toggle: (token: string, force?: boolean): boolean => {
      const next = force ?? !this.classes.has(token);
      if (next) this.classes.add(token);
      else this.classes.delete(token);
      return next;
    },
  };
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
}

class MemoryStorage implements CaptureStorageLike {
  readonly data = new Map<string, string>();
  getItem = (key: string): string | null => this.data.get(key) ?? null;
  setItem = (key: string, value: string): void => {
    this.data.set(key, value);
  };
}

const savedDescs = new Map<string, PropertyDescriptor | undefined>();
const patchDom = () => {
  if (savedDescs.size > 0) return;
  for (const name of ['HTMLInputElement', 'HTMLButtonElement'] as const) {
    savedDescs.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value: FakeElement, configurable: true, writable: true });
  }
};
afterEach(() => {
  for (const [name, desc] of savedDescs) {
    if (desc) Object.defineProperty(globalThis, name, desc);
    else Reflect.deleteProperty(globalThis, name);
  }
  savedDescs.clear();
});

const makeKrecHeader = (lifecycle: KrecHeader['lifecycle'] = 'diagnostics'): KrecHeader => ({
  schemaVersion: 2,
  lifecycle,
  matchId: 'RM07-1',
  attemptId: 1,
  coreBuildId: 'a'.repeat(64),
  romSha256: 'b'.repeat(64),
  sessionSaveHash: null,
  delay: 2,
  playerCount: 2,
  coldBoot: true,
  allPlayersConsented: lifecycle !== 'diagnostics',
  createdAtIso: '2026-12-10T16:00:00.000Z',
});

function makePolicy(search = '', storageEvents: EventTarget | null = null) {
  patchDom();
  const map = new Map<string, FakeElement>([
    [PLAY_IDS.optDiagnosticImages, new FakeElement()],
    [PLAY_IDS.toolbarDiagnosticImages, new FakeElement()],
    [PLAY_IDS.diagnosticImagesStatus, new FakeElement()],
  ]);
  // SAFETY: test double Document supplies getElementById only.
  const doc = Object.assign(Object.create(null), {
    getElementById: (id: string) => map.get(id) ?? null,
  }) satisfies object as Document;
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  const policy = startCapturePolicy({
    doc,
    search,
    localStorage: local,
    sessionStorage: session,
    storageEventTarget: storageEvents,
  });
  return { doc, map, local, session, policy };
}

const tokResp = (objectKey: string, retentionDays = 7) =>
  new Response(JSON.stringify({ token: 'signed-tok', objectKey, retentionDays, expiresAtSec: 9999999999 }), {
    status: 200,
  });

describe('Stage 7 diagnostics-model & capture policy', () => {
  it('honors ?screenshots=off, ?knperf=light, cross-tab storage opt-out, and sticky per-match opt-out', () => {
    for (const search of ['?screenshots=off', '?knperf=light']) {
      const { map, policy } = makePolicy(search);
      assert.equal(policy.forcedOff, true);
      assert.equal(policy.allowed(), false);
      assert.equal(map.get(PLAY_IDS.diagnosticImagesStatus)?.hidden, false);
      assert.equal(map.get(PLAY_IDS.optDiagnosticImages)?.disabled, true);
      policy.dispose();
    }

    const storageEvents = new EventTarget();
    const { local, policy } = makePolicy('', storageEvents);
    assert.equal(policy.allowed(), true);

    const revBefore = policy.revision;
    local.setItem(CAPTURE_STORAGE_KEY, 'off');
    storageEvents.dispatchEvent(Object.assign(new Event('storage'), { key: CAPTURE_STORAGE_KEY, newValue: 'off' }));
    assert.equal(policy.allowed(), false);
    assert.ok(policy.revision > revBefore);

    policy.setMatch('RM07-1');
    policy.setEnabled(true);
    assert.equal(policy.allowed(), false);

    assert.equal(
      diagnosticOptions({ hostname: 'prod.example', search: '?debug=1&knperf=light' }, () => null).devBuild,
      false,
    );
    assert.equal(diagnosticOptions({ hostname: 'localhost', search: '?debug=1' }, () => null).devBuild, true);
    assert.deepEqual(screenshotCrop(800, 400), { sx: 134, sy: 0, sw: 533, sh: 400 });
    assert.equal(measureCanvasHealth(new Uint8ClampedArray([220, 225, 190, 255])).solidPale, true);
    assert.notEqual(hashPixels(new Uint8ClampedArray([255, 0, 0, 255])), 0);
    policy.dispose();
  });

  it('enforces OG preview eligibility and uploads JPEG frames to /api/v2/rooms/:roomId/frame', async () => {
    const { policy } = makePolicy();
    assert.equal(shouldUploadOgPreview({ isHost: true, listed: true, hasPassword: false, captureAllowed: true }), true);
    for (const bad of [
      { isHost: false, listed: true, hasPassword: false, captureAllowed: true },
      { isHost: true, listed: false, hasPassword: false, captureAllowed: true },
      { isHost: true, listed: true, hasPassword: true, captureAllowed: true },
      { isHost: true, listed: true, hasPassword: false, captureAllowed: false },
    ]) {
      assert.equal(shouldUploadOgPreview(bad), false);
      const res = await uploadOgPreview({
        ...bad,
        policy: { allowed: () => bad.captureAllowed, revision: 0 },
        fetchImpl: async () => new Response(null, { status: 200 }),
        roomId: 'RM07',
        reconnectToken: 'reconn-1',
        bytes: new Uint8Array([0xff, 0xd8]),
      });
      assert.deepEqual([res.uploaded, res.reason], [false, 'og-gate-rejected']);
    }

    const calls: Array<{ url: string; method: string; contentType: string | null; auth: string | null }> = [];
    const ok = await uploadOgPreview({
      isHost: true,
      listed: true,
      hasPassword: false,
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        calls.push({
          url,
          method: init?.method ?? 'GET',
          contentType: headers.get('Content-Type'),
          auth: headers.get('Authorization'),
        });
        return new Response(null, { status: 204 });
      },
      roomId: 'RM 07',
      reconnectToken: 'reconn-1',
      bytes: new Uint8Array([0xff, 0xd8, 0xff]),
      policy,
    });
    assert.equal(ok.uploaded, true);
    assert.equal(roomFrameUploadPath('RM 07'), '/api/v2/rooms/RM%2007/frame');
    assert.deepEqual(calls[0], {
      url: '/api/v2/rooms/RM%2007/frame',
      method: 'PUT',
      contentType: 'image/jpeg',
      auth: 'Bearer reconn-1',
    });

    policy.setEnabled(false);
    const optedOut = await uploadRoomFrame({
      fetchImpl: async () => new Response(null, { status: 204 }),
      roomId: 'RM07',
      reconnectToken: 'reconn-1',
      bytes: new Uint8Array([1, 2, 3]),
      policy,
    });
    assert.deepEqual([optedOut.uploaded, optedOut.reason], [false, 'capture-opted-out']);
    policy.dispose();
  });

  it('forwards segment/receiverSlot/unresolvedFlagged on /api/v2/uploads/token and aborts on mid-flight opt-out', async () => {
    const { policy } = makePolicy();
    let capturedTokenBody: string | undefined;
    let putUrl: string | undefined;
    const trainRes = await uploadArtifactViaToken({
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/v2/uploads/token') {
          capturedTokenBody = typeof init?.body === 'string' ? init.body : undefined;
          return tokResp('training/RM07-1/1/slot-0/seg-1.gz', 90);
        }
        putUrl = url;
        return new Response(JSON.stringify({ ok: true }), { status: 201 });
      },
      roomId: 'RM07',
      reconnectToken: 'reconn-1',
      slot: 0,
      receiverSlot: 0,
      segment: 'seg-1',
      unresolvedFlagged: true,
      idempotencyKey: 'idem-key-1234',
      contentType: 'application/gzip',
      bytes: new Uint8Array([1, 2, 3]),
      hasMismatch: false,
      anyContributorWithdrawn: false,
      header: makeKrecHeader('training'),
      policy,
    });
    assert.equal(trainRes.uploaded, true);
    assert.equal(putUrl, '/api/v2/uploads/training/RM07-1/1/slot-0/seg-1.gz');
    assert.match(capturedTokenBody ?? '', /"receiverSlot":0/);
    assert.match(capturedTokenBody ?? '', /"segment":"seg-1"/);
    assert.match(capturedTokenBody ?? '', /"unresolvedFlagged":true/);

    let putCalled = false;
    const aborted = await uploadArtifactViaToken({
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/v2/uploads/token') {
          policy.setEnabled(false);
          return tokResp('diagnostics/RM07-1/1/krec.gz');
        }
        putCalled = true;
        return new Response(null, { status: 201 });
      },
      roomId: 'RM07',
      reconnectToken: 'reconn-1',
      idempotencyKey: 'idem-key-5678',
      contentType: 'application/gzip',
      bytes: new Uint8Array([4, 5]),
      hasMismatch: true,
      anyContributorWithdrawn: false,
      header: makeKrecHeader('diagnostics'),
      policy,
    });
    assert.deepEqual([aborted.uploaded, aborted.reason, putCalled], [false, 'capture-opted-out', false]);
    policy.dispose();
  });

  it('uploadRoomFrame forwards outer signal and enforces timeout when AbortSignal.any/timeout are absent', async () => {
    const origAny = AbortSignal.any;
    const origTimeout = AbortSignal.timeout;
    try {
      Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
      Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true });

      const outer = new AbortController();
      let seenAbort = false;
      const abortedRes = await uploadRoomFrame({
        fetchImpl: async (_input, init) =>
          await new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => {
              seenAbort = init.signal?.reason === 'outer-stop';
              rej(new Error('outer-aborted'));
            });
            outer.abort('outer-stop');
          }),
        roomId: 'RM08',
        reconnectToken: 'reconn-2',
        bytes: new Uint8Array([1, 2]),
        signal: outer.signal,
        timeoutMs: 60,
      });
      assert.deepEqual([abortedRes.uploaded, seenAbort], [false, true]);

      let timedOut = false;
      const timeoutRes = await uploadRoomFrame({
        fetchImpl: async (_input, init) =>
          await new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => {
              timedOut = true;
              rej(new Error('timeout-aborted'));
            });
          }),
        roomId: 'RM08',
        reconnectToken: 'reconn-2',
        bytes: new Uint8Array([1, 2]),
        timeoutMs: 15,
      });
      assert.deepEqual([timeoutRes.uploaded, timedOut], [false, true]);
    } finally {
      Object.defineProperty(AbortSignal, 'any', { value: origAny, configurable: true });
      Object.defineProperty(AbortSignal, 'timeout', { value: origTimeout, configurable: true });
    }
  });

  it('aborts in-flight uploadRoomFrame, uploadOgPreview, and artifact PUT immediately when capture policy opts out', async () => {
    const runMidFlightOptOut = async (
      kind: 'frame' | 'og' | 'artifact',
    ): Promise<{ readonly abortedImmediately: boolean; readonly res: Awaited<ReturnType<typeof uploadRoomFrame>> }> => {
      const { policy } = makePolicy();
      let abortedImmediately = false;
      const inFlightPut = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
        await new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal;
          assert.ok(sig);
          sig.addEventListener('abort', () => {
            abortedImmediately = true;
            reject(sig.reason instanceof Error ? sig.reason : new Error('aborted'));
          });
          queueMicrotask(() => policy.setEnabled(false));
        });

      const res =
        kind === 'frame'
          ? await uploadRoomFrame({
              fetchImpl: inFlightPut,
              roomId: 'RM09',
              reconnectToken: 'reconn-9',
              bytes: new Uint8Array([0xff, 0xd8]),
              timeoutMs: 60_000,
              policy,
            })
          : kind === 'og'
            ? await uploadOgPreview({
                isHost: true,
                listed: true,
                hasPassword: false,
                fetchImpl: inFlightPut,
                roomId: 'RM09',
                reconnectToken: 'reconn-9',
                bytes: new Uint8Array([0xff, 0xd8]),
                timeoutMs: 60_000,
                policy,
              })
            : await uploadArtifactViaToken({
                fetchImpl: async (input, init) => {
                  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                  if (url === '/api/v2/uploads/token') return tokResp('diagnostics/RM09-1/1/krec.gz');
                  return inFlightPut(input, init);
                },
                roomId: 'RM09',
                reconnectToken: 'reconn-9',
                idempotencyKey: 'idem-mid-put-1',
                contentType: 'application/gzip',
                bytes: new Uint8Array([1, 2]),
                hasMismatch: true,
                anyContributorWithdrawn: false,
                header: makeKrecHeader('diagnostics'),
                timeoutMs: 60_000,
                policy,
              });
      policy.dispose();
      return { abortedImmediately, res };
    };

    for (const kind of ['frame', 'og', 'artifact'] as const) {
      const { abortedImmediately, res } = await runMidFlightOptOut(kind);
      assert.equal(abortedImmediately, true, `${kind} PUT should abort immediately on policy opt-out`);
      assert.deepEqual([res.uploaded, res.reason], [false, 'capture-opted-out']);
    }
  });
});
