import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { gunzipSync, gzipSync } from 'fflate';
import type { KrecHeader } from '../../shared/protocol/krec-schemas.ts';
import type { RoomView, TrainingConsentStatus } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { z } from '../../shared/zod-jitless.ts';
import { parseRmgkKrec } from '../../web/play/krec-classic.ts';
import { createKrecRuntime, fetchCoreBuildId } from '../../web/play/krec-runtime.ts';
import { encodeBoundedTrainingGz } from '../../web/play/krec-upload-helpers.ts';
import {
  decodeCompressedKrec,
  decodeKrec,
  DEFAULT_MAX_MARKERS,
  encodeCompressedKrec,
  KrecRecorder,
  verifyKrecReplay,
} from '../../web/play/krec-v2.ts';
import {
  createObservabilityBatcher,
  MAX_EVENT_QUEUE,
  MAX_LOG_QUEUE,
  PAGEHIDE_BEACON_BUDGET_BYTES,
} from '../../web/play/observability-batcher.ts';
import {
  computeRoomConsentState,
  deriveLocalConsentStatus,
  mountPlayObservability,
} from '../../web/play/observability-wiring.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { handleReadSessionSave } from '../../web/workers/core-save-bridge.ts';
import type { WasmWorkerOutMessage } from '../../web/workers/worker-protocol.ts';

const CORE_BUILD_A = 'a'.repeat(64);
const CORE_BUILD_B = 'b'.repeat(64);
const ROM_SHA = 'c'.repeat(64);

const UploadTokenReqSchema = z.object({
  artifactKind: z.string().optional(),
  header: z.object({ lifecycle: z.string().optional() }).optional(),
});

function makeHeader(overrides: Partial<KrecHeader> = {}): KrecHeader {
  return {
    schemaVersion: 2,
    lifecycle: 'diagnostics',
    matchId: 'match-1',
    attemptId: 1,
    coreBuildId: CORE_BUILD_A,
    romSha256: ROM_SHA,
    sessionSaveHash: null,
    delay: 2,
    playerCount: 2,
    coldBoot: true,
    allPlayersConsented: false,
    createdAtIso: '2026-12-14T22:00:00.000Z',
    ...overrides,
  };
}

function makeRoomView(overrides: Partial<RoomView> = {}): RoomView {
  return {
    roomId: 'room-1',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: true,
    roomOwnerId: 'p1',
    matchHostSlot: 0,
    attemptId: 1,
    delay: 2,
    gameId: 'ssb64',
    romSha256: ROM_SHA,
    sessionSaveHash: null,
    anyContributorWithdrawn: false,
    seats: [
      {
        slot: 0,
        pid: 'p1',
        name: 'Host',
        seatGeneration: 1,
        connected: true,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: true,
        sealedAtFrame: null,
        trainingConsent: 'consented',
      },
      {
        slot: 1,
        pid: 'p2',
        name: 'Guest',
        seatGeneration: 1,
        connected: true,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: true,
        sealedAtFrame: null,
        trainingConsent: 'consented',
      },
      {
        slot: 2,
        pid: null,
        name: null,
        seatGeneration: 0,
        connected: false,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
        sealedAtFrame: null,
        trainingConsent: 'unknown',
      },
      {
        slot: 3,
        pid: null,
        name: null,
        seatGeneration: 0,
        connected: false,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
        sealedAtFrame: null,
        trainingConsent: 'unknown',
      },
    ],
    spectatorCount: 0,
    state: 'playing',
    ...overrides,
  };
}

class FakeButton extends EventTarget {
  hidden = true;
  disabled = false;
  title = '';
  getAttribute(name: string): string | null {
    return name === 'hidden' && this.hidden ? '' : null;
  }
  setAttribute(name: string, val: string): void {
    if (name === 'hidden') this.hidden = true;
    if (name === 'title') this.title = val;
  }
  removeAttribute(name: string): void {
    if (name === 'hidden') this.hidden = false;
  }
}

function makeFakeDoc(exportBtn: FakeButton): Document {
  // SAFETY: test double Document provides only getElementById exercised by krec-runtime.ts.
  return Object.assign(Object.create(null), {
    getElementById(id: string): FakeButton | null {
      return id === PLAY_IDS.toolbarExportKrec ? exportBtn : null;
    },
  });
}

interface RecordedFetch {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly bodyText: string | null;
  readonly bodyBytes: Uint8Array | null;
  readonly keepalive: boolean;
}

describe('M2 KrecRecorder + krec-runtime + observability-batcher + consent wiring', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('KrecRecorder bounds records, checkpoints, arrivalSamples, and markers (512 max) with O(1) ring evictions', () => {
    const rec = new KrecRecorder(makeHeader(), {
      maxRecords: 4,
      maxCheckpoints: 3,
      maxArrivalSamples: 3,
      maxMarkers: 5,
    });
    const inp: N64Input = { buttons: 0x0001, lx: 12, ly: -8, cx: 0, cy: 0 };
    for (let f = 0; f < 10; f += 1) {
      rec.recordInput(f, 0, { ...inp, lx: f });
      rec.recordCheckpoint(f, (0x80000000 + f) >>> 0, 0);
      rec.recordArrivalSample({
        slot: 1,
        frame: f,
        input: [f, 1, 2, 3, 4],
        receivedAtMs: 100 + f,
        emulatedFrameAtArrival: Math.max(0, f - 1),
      });
      rec.recordMarker(f % 2 === 0 ? 'rollback' : 'stall', f, `d-${f}`);
    }
    assert.equal(rec.getRecordCount(), 4);
    assert.equal(rec.getCheckpointCount(), 3);
    assert.equal(rec.getArrivalSampleCount(), 3);
    assert.equal(rec.getMarkers().length, 5);
    assert.deepEqual(rec.getDroppedCounts(), {
      records: 6,
      checkpoints: 7,
      arrivalSamples: 7,
      markers: 5,
    });
    const decoded = decodeKrec(rec.encode());
    assert.deepEqual(
      decoded.records.map((r) => r.frame),
      [6, 7, 8, 9],
    );
    assert.deepEqual(
      decoded.checkpoints.map((c) => [c.frame, c.rdramHash, c.cpuHash]),
      [
        [7, 0x80000007 >>> 0, 0],
        [8, 0x80000008 >>> 0, 0],
        [9, 0x80000009 >>> 0, 0],
      ],
    );
    assert.equal(DEFAULT_MAX_MARKERS, 512);
  });

  it('fetchCoreBuildId reads /core/core-manifest.json, falls back to 64-hex launch.coreBuildId, and fails closed otherwise', async () => {
    const manifestFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ coreBuildId: CORE_BUILD_A }), { status: 200 });
    assert.equal(await fetchCoreBuildId(manifestFetch, CORE_BUILD_B), CORE_BUILD_A);

    const failFetch: typeof fetch = async () => new Response('missing', { status: 404 });
    assert.equal(await fetchCoreBuildId(failFetch, CORE_BUILD_B), CORE_BUILD_B);
    assert.equal(await fetchCoreBuildId(failFetch, 'not-a-sha256'), null);
  });

  it('krec-runtime enforces diagnostics/, training/, and shared/ lifecycles + session-save co-upload + fail-closed checks', async () => {
    const requests: RecordedFetch[] = [];
    let allowDiagnostics = true;
    const exportBtn = new FakeButton();
    const doc = makeFakeDoc(exportBtn);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      let bodyText: string | null = null;
      let bodyBytes: Uint8Array | null = null;
      if (typeof init?.body === 'string') bodyText = init.body;
      else if (init?.body instanceof Uint8Array) bodyBytes = new Uint8Array(init.body);
      requests.push({ url, method, headers, bodyText, bodyBytes, keepalive: Boolean(init?.keepalive) });

      if (url === '/core/core-manifest.json') {
        return new Response(JSON.stringify({ coreBuildId: CORE_BUILD_A }), { status: 200 });
      }
      if (url === '/api/v2/uploads/token') {
        const body = UploadTokenReqSchema.parse(JSON.parse(bodyText ?? '{}'));
        const lifecycle = body.header?.lifecycle ?? 'diagnostics';
        const ext = body.artifactKind === 'session-save' ? 'bin.gz' : lifecycle === 'shared' ? 'krec.gz' : 'knrec.gz';
        return new Response(
          JSON.stringify({
            token: `tok-${body.artifactKind ?? 'krec'}`,
            objectKey: `${lifecycle}/obj.${ext}`,
            retentionDays: 14,
            expiresAtSec: 3600,
          }),
          { status: 200 },
        );
      }
      if (method === 'PUT' && url.startsWith('/api/v2/uploads/')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const runtime = createKrecRuntime({
      doc,
      roomId: 'room-1',
      fetchImpl: mockFetch,
      getReconnectToken: () => 'recon-1',
      getLocalSlot: () => 0,
      getTrainingReceipt: () => '1'.repeat(64),
      capturePolicy: {
        revision: 1,
        allowed: () => allowDiagnostics,
      },
      nowIso: () => '2026-12-14T22:05:00.000Z',
    });
    cleanups.push(() => runtime.dispose());

    runtime.startAttempt({
      attemptId: 1,
      matchId: 'match-1',
      romSha256: ROM_SHA,
      delay: 2,
      playerCount: 2,
      localSlot: 0,
      coldBoot: true,
    });
    await runtime.captureSessionSave(() => new Uint8Array([1, 2, 3, 4]));
    runtime.onLocalInput(1, 0, 10, [{ buttons: 3, lx: 10, ly: -5, cx: 0, cy: 0 }]);
    runtime.onConfirmedHash(1, 10, 0xdeadbeef);

    // 1. Training blocked before arrival samples & consent
    const noConsent = await runtime.flushTrainingOnAttemptEnd();
    assert.equal(noConsent.uploaded, false);
    assert.equal(noConsent.reason, 'consent-withdrawn-or-missing');

    runtime.noteRoomConsent({ allPlayersConsented: true, anyContributorWithdrawn: false });
    assert.equal(exportBtn.hidden, false);

    const noArrivals = await runtime.flushTrainingOnAttemptEnd();
    assert.equal(noArrivals.uploaded, false);
    assert.equal(noArrivals.reason, 'no-arrival-samples');

    // Add arrival sample and flush training/
    runtime.onRemoteInput(1, 1, 10, { buttons: 7, lx: -4, ly: 9, cx: 0, cy: 0 }, 500, 9);
    const trainRes = await runtime.flushTrainingOnAttemptEnd();
    assert.equal(trainRes.uploaded, true);
    assert.equal(trainRes.lifecycle, 'training');
    assert.equal(trainRes.sessionSaveKey, null);
    const trainTokReq = requests.find(
      (r) => r.url === '/api/v2/uploads/token' && (r.bodyText ?? '').includes('"lifecycle":"training"'),
    );
    assert.match(trainTokReq?.bodyText ?? '', new RegExp(`"trainingReceipt":"${'1'.repeat(64)}"`));

    const noReceiptRt = createKrecRuntime({
      roomId: 'room-no-rcpt',
      fetchImpl: mockFetch,
      getReconnectToken: () => 'recon-1',
      getLocalSlot: () => 0,
    });
    cleanups.push(() => noReceiptRt.dispose());
    noReceiptRt.startAttempt({
      attemptId: 1,
      matchId: 'room-no-rcpt-1',
      romSha256: ROM_SHA,
      delay: 1,
      playerCount: 2,
      localSlot: 0,
    });
    noReceiptRt.noteRoomConsent({ allPlayersConsented: true, anyContributorWithdrawn: false });
    noReceiptRt.onRemoteInput(1, 1, 1, { buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }, 100, 1);
    const missingRcpt = await noReceiptRt.flushTrainingOnAttemptEnd();
    assert.deepEqual([missingRcpt.uploaded, missingRcpt.reason], [false, 'missing-training-receipt']);

    // 2. Shared replay export works on coldBoot + allPlayersConsented + co-uploads session-save
    const sharedRes = await runtime.exportSharedReplay();
    assert.equal(sharedRes.uploaded, true);
    assert.equal(sharedRes.lifecycle, 'shared');
    assert.ok(sharedRes.sessionSaveKey);

    // 3. Diagnostics mismatch co-uploads krec + session-save
    const diagRes = await runtime.onDesync(10);
    assert.equal(diagRes.uploaded, true);
    assert.equal(diagRes.lifecycle, 'diagnostics');
    assert.ok(diagRes.sessionSaveKey);

    // Verify shared/ uploaded compressed RMG-K KRC1 .krec AND diagnostics/ uploaded .knrec.gz
    const sharedPut = requests.find(
      (r) =>
        r.method === 'PUT' &&
        r.url.endsWith('/shared/obj.krec.gz') &&
        r.headers.get('content-type') === 'application/gzip' &&
        r.bodyBytes !== null &&
        r.bodyBytes[0] === 0x1f,
    );
    assert.ok(sharedPut?.bodyBytes);
    const decodedClassic = parseRmgkKrec(gunzipSync(sharedPut.bodyBytes));
    assert.equal(decodedClassic.magic, 'KRC1');
    assert.equal(decodedClassic.numPlayers, 2);
    assert.deepEqual(JSON.parse(decodedClassic.metadataJson ?? '{}').coreBuildId, CORE_BUILD_A);

    const diagPut = requests.find(
      (r) =>
        r.method === 'PUT' &&
        r.url.endsWith('/diagnostics/obj.knrec.gz') &&
        r.headers.get('content-type') === 'application/gzip' &&
        r.bodyBytes !== null &&
        r.bodyBytes[0] === 0x1f,
    );
    assert.ok(diagPut?.bodyBytes);
    const decodedDiag = decodeCompressedKrec(diagPut.bodyBytes);
    assert.equal(decodedDiag.header.coreBuildId, CORE_BUILD_A);

    // Verify warm boot blocks shared/ button & export
    runtime.markWarmBoot();
    assert.equal(exportBtn.hidden, true);
    const warmExport = await runtime.exportSharedReplay();
    assert.equal(warmExport.uploaded, false);
    assert.equal(warmExport.reason, 'cold-boot-required');

    // Verify opt-out blocks diagnostics on new attempt
    runtime.startAttempt({
      attemptId: 2,
      matchId: 'match-2',
      romSha256: ROM_SHA,
      delay: 2,
      playerCount: 2,
      localSlot: 0,
      coldBoot: true,
    });
    allowDiagnostics = false;
    const optedOutDiag = await runtime.onDesync(1);
    assert.equal(optedOutDiag.uploaded, false);
    assert.equal(optedOutDiag.reason, 'capture-opted-out');
  });

  it('observability-batcher enforces queue bounds, pagehide 60 KiB priority budget, and sendBeacon Blob fallback without query token', async () => {
    const fetchUrls: string[] = [];
    const beaconPayloads: Array<{ readonly url: string; readonly bytes: Uint8Array; readonly json: string }> = [];
    let failFetchOnPagehide = true;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : String(input);
      fetchUrls.push(url);
      if (init?.keepalive && failFetchOnPagehide) {
        throw new Error('pagehide fetch aborted');
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const batcher = createObservabilityBatcher({
      roomId: 'room-1',
      fetchImpl: mockFetch,
      getReconnectToken: () => 'secret-recon-token',
      flushIntervalMs: 0,
      sendBeacon: (url, blob) => {
        const bytes = new Uint8Array(blob.size);
        beaconPayloads.push({ url, bytes, json: '' });
        void blob.text().then((txt) => {
          const item = beaconPayloads.find((b) => b.url === url && b.bytes === bytes);
          if (item) {
            const idx = beaconPayloads.indexOf(item);
            beaconPayloads[idx] = { url, bytes, json: txt };
          }
        });
        return true;
      },
      nowIso: () => '2026-12-14T22:10:00.000Z',
    });
    cleanups.push(() => batcher.dispose());

    batcher.setSessionContext({
      matchId: 'match-1',
      attemptId: 1,
      slot: 0,
      playerName: 'Host',
      mode: 'rollback',
    });

    for (let i = 0; i < MAX_LOG_QUEUE + 50; i += 1) {
      batcher.enqueueLog(`log-line-${i}-${'x'.repeat(200)}`, 'log');
    }
    for (let i = 0; i < MAX_EVENT_QUEUE + 25; i += 1) {
      batcher.enqueueClientEvent({ type: 'ui_ping', message: `ev-${i}` });
    }
    assert.deepEqual(batcher.getQueueSizes(), {
      logs: MAX_LOG_QUEUE,
      events: MAX_EVENT_QUEUE,
      desyncs: 0,
      hasPendingMetrics: false,
    });

    batcher.updateMatchMetrics({
      matchId: 'match-1',
      attemptId: 1,
      slot: 0,
      mode: 'rollback',
      frames: 1200,
      durationSec: 20,
      mismatchCount: 1,
    });
    failFetchOnPagehide = true;
    const report = batcher.flushOnPageHide();
    await new Promise((r) => setTimeout(r, 20));

    assert.ok(report.sent >= 2);
    assert.ok(report.bytesUsed <= PAGEHIDE_BEACON_BUDGET_BYTES);
    assert.ok(beaconPayloads.length >= 2);
    assert.equal(beaconPayloads[0]?.url, '/api/v2/observability/match-metrics');
    for (const call of [...fetchUrls, ...beaconPayloads.map((b) => b.url)]) {
      assert.equal(call.includes('reconnectToken='), false);
    }
    assert.ok(beaconPayloads[0]?.json.includes('"reconnectToken":"secret-recon-token"'));
  });

  it('observability-wiring computes room consent state and emits set-training-consent transitions', () => {
    const viewConsented = makeRoomView();
    assert.deepEqual(computeRoomConsentState(viewConsented), {
      allPlayersConsented: true,
      anyContributorWithdrawn: false,
    });

    const viewWithdrawn = makeRoomView({
      anyContributorWithdrawn: true,
    });
    assert.deepEqual(computeRoomConsentState(viewWithdrawn), {
      allPlayersConsented: false,
      anyContributorWithdrawn: true,
    });

    assert.equal(
      deriveLocalConsentStatus({ notice: 1, state: 'sharing' }, { receipt: CORE_BUILD_A, revision: 1 }, 'unknown'),
      'consented',
    );
    assert.equal(deriveLocalConsentStatus({ notice: 1, state: 'off' }, undefined, 'consented'), 'withdrawn');

    const sentConsents: TrainingConsentStatus[] = [];
    let authActive = false;
    const obs = mountPlayObservability({
      roomId: 'room-1',
      fetchImpl: async () => new Response(JSON.stringify({ coreBuildId: CORE_BUILD_A }), { status: 200 }),
      launchCoreBuildId: CORE_BUILD_A,
      getReconnectToken: () => 'tok-1',
      getLocalSlot: () => 0,
      sendTrainingConsent: (c) => {
        sentConsents.push(c);
        return true;
      },
      getTrainingConsent: () => ({
        authorization: () => (authActive ? { receipt: CORE_BUILD_A, revision: 1 } : undefined),
        getPreference: () => ({ notice: 1, state: authActive ? 'sharing' : 'off' }),
      }),
    });
    cleanups.push(() => obs.dispose());

    obs.onJoined();
    authActive = true;
    obs.onTrainingAuthChange({ receipt: CORE_BUILD_A, revision: 2 });
    obs.onTrainingConsentChoice('decline');
    assert.deepEqual(sentConsents, ['declined', 'consented', 'withdrawn']);
  });

  it('core-save-bridge safely reads and transfers session save bytes or returns null when absent', () => {
    const msgs: Array<{ msg: WasmWorkerOutMessage; transfer: Transferable[] | undefined }> = [];
    const fakeCore = {
      readSessionSave: () => new Uint8Array([0x4b, 0x4e, 0x01, 0x02]),
    };
    handleReadSessionSave(fakeCore, false, 7, 42, (msg, transfer) => {
      msgs.push({ msg, transfer });
    });
    assert.equal(msgs.length, 1);
    const okMsg = msgs[0]!.msg;
    assert.equal(okMsg.kind, 'session-save-read');
    if (okMsg.kind === 'session-save-read') {
      assert.equal(okMsg.generation, 7);
      assert.equal(okMsg.requestId, 42);
      assert.ok(okMsg.saveBytes instanceof ArrayBuffer);
      assert.deepEqual(new Uint8Array(okMsg.saveBytes), new Uint8Array([0x4b, 0x4e, 0x01, 0x02]));
    }
    assert.equal(msgs[0]!.transfer?.length, 1);

    handleReadSessionSave(null, true, 7, 43, (msg, transfer) => {
      msgs.push({ msg, transfer });
    });
    const nullMsg = msgs[1]!.msg;
    assert.equal(nullMsg.kind, 'session-save-read');
    if (nullMsg.kind === 'session-save-read') assert.equal(nullMsg.saveBytes, null);
  });

  it('Gate 2 invariants: fail-closed capturePolicy, 256-char UA clamp, non-dangling sessionSaveHash, consent-gated arrivalSamples, and Set-based queue drain', async () => {
    const tokenHeaders: Array<string | null> = [];
    const metricsPayloads: Array<{ endedBy?: string | undefined; frames?: number | undefined }> = [];
    const clientPayloads: Array<{ userAgent?: string | undefined; events: Array<{ type: string }> }> = [];

    // 1. session-save upload failure clears sessionSaveHash to null on .krec upload & arrivalSamples gated on consent
    const rt = createKrecRuntime({
      roomId: 'room-1',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        if (url === '/core/core-manifest.json') {
          return new Response(JSON.stringify({ coreBuildId: CORE_BUILD_A }), { status: 200 });
        }
        if (url === '/api/v2/uploads/token') {
          const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
          if (body.artifactKind === 'krec') tokenHeaders.push(body.header?.sessionSaveHash ?? null);
          return new Response(
            JSON.stringify({
              token: 'tok',
              objectKey: `${body.header?.lifecycle ?? 'diagnostics'}/${body.artifactKind}.gz`,
              retentionDays: 7,
              expiresAtSec: 3600,
            }),
            { status: 200 },
          );
        }
        if (url.includes('session-save.gz')) return new Response('r2 err', { status: 500 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      getReconnectToken: () => 'recon-1',
      getLocalSlot: () => 0,
      getTrainingReceipt: () => '1'.repeat(64),
      capturePolicy: { revision: 1, allowed: () => true },
    });
    cleanups.push(() => rt.dispose());

    rt.startAttempt({ attemptId: 1, matchId: 'm1', romSha256: ROM_SHA, delay: 2, playerCount: 2, localSlot: 0 });
    await rt.captureSessionSave(() => new Uint8Array([9, 8, 7]));
    // Unconsented remote input must NOT record arrival sample
    rt.onRemoteInput(1, 1, 5, { buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }, 100, 5);
    assert.equal(rt.getRecorder()?.getArrivalSampleCount(), 0);
    const desyncOut = await rt.onDesync(5);
    assert.equal(desyncOut.uploaded, true);
    assert.equal(desyncOut.sessionSaveKey, null);
    assert.deepEqual(tokenHeaders, [null]);

    // 2. Batcher Set-based removal preserves concurrent overflow entries & normalizes empty endedBy + userAgent <= 256
    const unblockFlush: Array<() => void> = [];
    const batcher = createObservabilityBatcher({
      roomId: 'room-1',
      flushIntervalMs: 0,
      getReconnectToken: () => 'tok-1',
      userAgent: 'A'.repeat(350),
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
        if (url.endsWith('/match-metrics')) {
          metricsPayloads.push(body);
          await new Promise<void>((res) => {
            unblockFlush.push(res);
          });
        } else if (url.endsWith('/client-events')) {
          clientPayloads.push(body);
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    cleanups.push(() => batcher.dispose());
    batcher.setSessionContext({ matchId: 'm1', attemptId: 1, slot: 0, mode: 'rollback', endedBy: '   ' });
    batcher.updateMatchMetrics({ matchId: 'm1', attemptId: 1, endedBy: '   ', frames: 50 });
    for (let i = 0; i < MAX_EVENT_QUEUE; i += 1) batcher.enqueueClientEvent({ type: `ev-${i}` });

    const flushing = batcher.flush({ endedBy: '   ' });
    await new Promise((r) => setTimeout(r, 5));
    // Overflow eventQueue while match-metrics await is in flight
    batcher.enqueueClientEvent({ type: 'ev-overflow-new' });
    unblockFlush.forEach((fn) => fn());
    await flushing;

    assert.equal(metricsPayloads[0]?.endedBy, undefined);
    assert.equal(clientPayloads[0]?.userAgent?.length, 256);
    const allTypes = clientPayloads.flatMap((p) => p.events.map((e) => e.type));
    assert.equal(allTypes.includes('ev-overflow-new'), true);

    // 3. observability-wiring defaults capturePolicy to fail-closed (false) when omitted
    const obsNoPolicy = mountPlayObservability({
      roomId: 'room-1',
      fetchImpl: async () => new Response(JSON.stringify({ coreBuildId: CORE_BUILD_A }), { status: 200 }),
      getReconnectToken: () => 'tok-1',
      getLocalSlot: () => 0,
      sendTrainingConsent: () => true,
      userAgent: 'B'.repeat(300),
    });
    cleanups.push(() => obsNoPolicy.dispose());
    obsNoPolicy.syncRoomView(makeRoomView());
    const rejected = await obsNoPolicy.krec.onDesync(1);
    assert.equal(rejected.uploaded, false);
    assert.equal(rejected.reason, 'capture-opted-out');
  });

  it('hashes compressed session-save bytes, aborts export on mid-flight withdrawal, preserves markers, verifies combined hashes, and blocks truncated or streaming shared exports', async () => {
    // A. sessionSaveHash matches gzipped upload bytes; shared export aborts before PUT if consent withdraws post-token; streaming blocks export
    const putSaveBodies: Uint8Array[] = [];
    const putKeys: string[] = [];
    let mintedSaveHash: string | null = null;
    let triggerWithdrawAfterToken = false;
    const rt = createKrecRuntime({
      roomId: 'R-SEC',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        if (url === '/core/core-manifest.json') {
          return new Response(JSON.stringify({ coreBuildId: CORE_BUILD_A }), { status: 200 });
        }
        if (url === '/api/v2/uploads/token') {
          const reqBody = z
            .object({
              artifactKind: z.string(),
              header: z.object({ lifecycle: z.string(), sessionSaveHash: z.string().nullable() }),
            })
            .parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
          if (reqBody.artifactKind === 'session-save') mintedSaveHash = reqBody.header.sessionSaveHash;
          if (triggerWithdrawAfterToken) {
            rt.noteRoomConsent({ allPlayersConsented: false, anyContributorWithdrawn: true });
          }
          return new Response(
            JSON.stringify({
              token: 'tok',
              objectKey: `${reqBody.header.lifecycle}/${reqBody.artifactKind}.gz`,
              retentionDays: 30,
              expiresAtSec: 3600,
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/v2/uploads/')) {
          putKeys.push(url);
          if (init?.body instanceof Uint8Array) putSaveBodies.push(new Uint8Array(init.body));
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      getReconnectToken: () => 'tok-1',
      getLocalSlot: () => 0,
    });
    cleanups.push(() => rt.dispose());

    rt.noteRoomConsent({ allPlayersConsented: true, anyContributorWithdrawn: false });
    rt.startAttempt({
      attemptId: 1,
      matchId: 'R-SEC-1',
      romSha256: ROM_SHA,
      delay: 1,
      playerCount: 2,
      localSlot: 0,
      mode: 'rollback',
    });
    await rt.captureSessionSave(() => new Uint8Array([10, 20, 30, 40]));
    rt.onLocalInput(1, 0, 0, [{ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }]);
    const okExport = await rt.exportSharedReplay();
    assert.equal(okExport.uploaded, true);
    assert.ok(mintedSaveHash);
    assert.ok(putSaveBodies.length >= 1);
    const actualGzSha = createHash('sha256').update(putSaveBodies[0]!).digest('hex');
    assert.equal(actualGzSha, mintedSaveHash);

    // Mid-flight consent withdrawal after token response aborts BEFORE PUT
    putKeys.length = 0;
    triggerWithdrawAfterToken = true;
    const blockedExport = await rt.exportSharedReplay();
    assert.equal(blockedExport.uploaded, false);
    assert.equal(blockedExport.reason, 'consent-withdrawn-or-missing');
    assert.equal(putKeys.length, 0);

    // Streaming mode blocks shared export
    triggerWithdrawAfterToken = false;
    rt.noteRoomConsent({ allPlayersConsented: true, anyContributorWithdrawn: false });
    rt.startAttempt({
      attemptId: 2,
      matchId: 'R-SEC-2',
      romSha256: ROM_SHA,
      delay: 0,
      playerCount: 2,
      localSlot: 0,
      mode: 'streaming',
    });
    const streamBlocked = await rt.exportSharedReplay();
    assert.equal(streamBlocked.uploaded, false);
    assert.equal(streamBlocked.reason, 'streaming-unsupported');

    // B. Combined checkpoint hash verification & marker round-trip & truncated shared ring rejection
    const rec = new KrecRecorder(
      makeHeader({ lifecycle: 'shared', allPlayersConsented: true, coldBoot: true, checkpointHashMode: 'combined' }),
      { maxRecords: 4 },
    );
    rec.recordInput(0, 0, { buttons: 0x4000, lx: 1, ly: 2, cx: 0, cy: 0 });
    rec.recordInput(1, 0, { buttons: 0x0001, lx: 3, ly: 4, cx: 0, cy: 0 });
    rec.recordCheckpoint(2, (0x12345678 ^ 0xabcdef01) >>> 0, 0);
    rec.recordMarker('rollback', 1, 'rb=1');
    rec.recordMarker('stall', 2, 'ms=400');
    const decoded = decodeCompressedKrec(gzipSync(rec.encode()));
    assert.deepEqual(decoded.markers, [
      { kind: 'rollback', frame: 1, detail: 'rb=1' },
      { kind: 'stall', frame: 2, detail: 'ms=400' },
    ]);
    let fCount = 0;
    const rep = verifyKrecReplay(decoded, {
      coreBuildId: CORE_BUILD_A,
      getFrame: () => fCount,
      stepFrame: () => {
        fCount += 1;
      },
      saveSnapshot: () => ({ frame: fCount, bytes: new Uint8Array(0), rdramHash: 0, cpuHash: 0 }),
      loadSnapshot: () => true,
      getConfirmedHashes: () => ({ rdramHash: 0x12345678, cpuHash: 0xabcdef01 }),
    });
    assert.equal(rep.ok, true);

    // Ring truncation blocks full cold-boot shared replay export
    rec.recordInput(2, 0, { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    rec.recordInput(3, 0, { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    rec.recordInput(4, 0, { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    assert.throws(() => rec.encode(), /after earliest input records were evicted/);
  });

  it('preserves batcher metrics & per-match logs across switches, deduplicates pagehide vs in-flight, chunks >64 KiB backlogs without keepalive, and keeps detached pagehide training uploads alive', async () => {
    // 1. In-flight metrics replacement, cross-match log isolation, in-flight pagehide dedup, and non-keepalive backlog chunking
    let releaseMetrics: (() => void) | null = null;
    const unblockQueue: Array<() => void> = [];
    const ReqBodySchema = z.object({
      matchId: z.string().optional(),
      frames: z.number().optional(),
    });
    const requests: Array<{
      url: string;
      rawBody: string;
      matchId: string | undefined;
      frames: number | undefined;
      keepalive: boolean | undefined;
    }> = [];
    const recordReq = (input: string | URL | Request, init?: RequestInit): string => {
      const url = typeof input === 'string' ? input : String(input);
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      const parsed = ReqBodySchema.parse(JSON.parse(rawBody));
      requests.push({ url, rawBody, matchId: parsed.matchId, frames: parsed.frames, keepalive: init?.keepalive });
      return url;
    };
    const batcher = createObservabilityBatcher({
      roomId: 'R-BCH',
      flushIntervalMs: 0,
      getReconnectToken: () => 'tok-bch',
      fetchImpl: async (input, init) => {
        const url = recordReq(input, init);
        if (url.endsWith('/match-metrics') && !releaseMetrics) {
          await new Promise<void>((res) => {
            releaseMetrics = res;
            unblockQueue.push(res);
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    cleanups.push(() => batcher.dispose());

    batcher.setSessionContext({ matchId: 'R-BCH-1', attemptId: 1, slot: 0, mode: 'rollback' });
    batcher.enqueueLog('match-1-line');
    batcher.enqueueClientEvent({ type: 'ev-inflight', matchId: 'R-BCH-1' });
    batcher.updateMatchMetrics({ matchId: 'R-BCH-1', attemptId: 1, frames: 100 });
    const firstFlush = batcher.flush();
    await new Promise((r) => setTimeout(r, 5));

    // Replace metrics, switch context to match 2, and fire pagehide BEFORE firstFlush finishes
    batcher.updateMatchMetrics({ matchId: 'R-BCH-1', attemptId: 1, frames: 250, endedBy: 'match-end' });
    batcher.setSessionContext({ matchId: 'R-BCH-2', attemptId: 2, slot: 0, mode: 'rollback' });
    batcher.enqueueLog('match-2-line');
    batcher.enqueueClientEvent({ type: 'ev-new-pagehide', matchId: 'R-BCH-2' });
    batcher.flushOnPageHide();
    assert.equal(unblockQueue.length, 1);
    unblockQueue[0]!();
    await firstFlush;

    // Newer match-1 metrics snapshot survived & flushed; match-1 logs stayed on match R-BCH-1
    const metricFrames = requests.filter((r) => r.url.endsWith('/match-metrics')).map((r) => r.frames);
    assert.ok(metricFrames.includes(250));
    const logReqs = requests.filter((r) => r.url.endsWith('/session-logs'));
    assert.ok(logReqs.some((r) => r.matchId === 'R-BCH-1' && r.rawBody.includes('match-1-line')));
    // pagehide sent ev-new-pagehide immediately while in-flight client-events did not duplicate when flushed next
    const inflightEvPosts = requests.filter(
      (r) => r.url.endsWith('/client-events') && r.rawBody.includes('ev-inflight'),
    );
    assert.equal(inflightEvPosts.length, 1);

    // Non-pagehide backlog (>256 KiB / >64 KiB) never uses keepalive and splits cleanly across multiple POSTs
    const backlogBatcher = createObservabilityBatcher({
      roomId: 'R-LOG',
      flushIntervalMs: 0,
      getReconnectToken: () => 'tok-log',
      fetchImpl: async (input, init) => {
        recordReq(input, init);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    cleanups.push(() => backlogBatcher.dispose());
    backlogBatcher.setSessionContext({ matchId: 'R-LOG-1', attemptId: 1, slot: 0, mode: 'rollback' });
    const bigLine = 'x'.repeat(2500);
    for (let i = 0; i < 120; i += 1) backlogBatcher.enqueueLog(`${i}:${bigLine}`);
    await backlogBatcher.flush();
    const backlogPosts = requests.filter((r) => r.url.endsWith('/session-logs') && r.matchId === 'R-LOG-1');
    assert.ok(backlogPosts.length >= 2);
    assert.equal(
      backlogPosts.every((p) => p.keepalive !== true),
      true,
    );

    // 2. Detached pagehide training upload survives immediate dispose() + bounded <= 56 KiB + delay-free arrival frame + seal-tail recovered input
    const uploadInits: Array<{ url: string; keepalive: boolean | undefined; aborted: boolean; size: number }> = [];
    const obs = mountPlayObservability({
      roomId: 'R-EXIT',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const sig = init?.signal;
        if (url === '/core/core-manifest.json') {
          return new Response(JSON.stringify({ coreBuildId: CORE_BUILD_A }), { status: 200 });
        }
        if (url === '/api/v2/uploads/token') {
          const reqParsed = z
            .object({ trainingReceipt: z.string().optional() })
            .parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
          assert.equal(reqParsed.trainingReceipt, 'r-1');
          await new Promise((r) => setTimeout(r, 15));
          return new Response(
            JSON.stringify({
              token: 'tok-exit',
              objectKey: 'training/R-EXIT-1/slot-0/seg-1.gz',
              retentionDays: 90,
              expiresAtSec: 3600,
            }),
            { status: 200 },
          );
        }
        uploadInits.push({
          url,
          keepalive: init?.keepalive,
          aborted: sig?.aborted ?? false,
          size: init?.body instanceof Uint8Array ? init.body.byteLength : 0,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      getReconnectToken: () => 'tok-exit',
      getLocalSlot: () => 0,
      sendTrainingConsent: () => true,
      getCapturePolicy: () => ({ revision: 1, allowed: () => true }),
      getTrainingConsent: () => ({
        authorization: () => ({
          token: 't',
          scope: 'ml-training',
          consentVersion: 1,
          grantedAtMs: 1,
          receipt: 'r-1',
          revision: 1,
        }),
        getPreference: () => ({ state: 'sharing', updatedAtMs: 1, notice: 1 }),
      }),
    });
    cleanups.push(() => obs.dispose());
    obs.onJoined();
    obs.syncRoomView(
      makeRoomView({
        roomId: 'R-EXIT',
        state: 'playing',
        attemptId: 1,
        delay: 4,
        captureAllowed: true,
        seats: [
          {
            slot: 0,
            pid: 'p0',
            name: 'Host',
            seatGeneration: 1,
            connected: true,
            disconnectedAtMs: null,
            romReady: true,
            sfuOnlyPreferred: false,
            trainingConsent: 'consented',
            sealedAtFrame: null,
          },
          {
            slot: 1,
            pid: 'p1',
            name: 'Guest',
            seatGeneration: 1,
            connected: true,
            disconnectedAtMs: null,
            romReady: true,
            sfuOnlyPreferred: false,
            trainingConsent: 'consented',
            sealedAtFrame: null,
          },
          {
            slot: 2,
            pid: null,
            name: null,
            seatGeneration: 0,
            connected: false,
            disconnectedAtMs: null,
            romReady: false,
            sfuOnlyPreferred: false,
            sealedAtFrame: null,
          },
          {
            slot: 3,
            pid: null,
            name: null,
            seatGeneration: 0,
            connected: false,
            disconnectedAtMs: null,
            romReady: false,
            sfuOnlyPreferred: false,
            sealedAtFrame: null,
          },
        ],
      }),
    );
    obs.onStats({ fps: 60, frame: 10, rollbacks: 0 });
    obs.onLocalInput(1, 0, 14, [{ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }]);
    obs.onRemoteInput(1, 1, 10, { buttons: 2, lx: 5, ly: 0, cx: 0, cy: 0 });
    obs.onRecoveredRemoteInput(1, 1, 11, { buttons: 4, lx: 0, ly: 0, cx: 0, cy: 0 });
    const samples = obs.krec.getRecorder()?.getArrivalSamples() ?? [];
    assert.equal(samples.length, 1);
    assert.equal(samples[0]?.emulatedFrameAtArrival, 10);
    assert.equal(
      obs.krec
        .getRecorder()
        ?.getRecords()
        .some((r) => r.frame === 11 && r.input.buttons === 4),
      true,
    );

    obs.onPageHide();
    obs.dispose();
    await new Promise((r) => setTimeout(r, 40));
    const krecPut = uploadInits.find((u) => u.url.includes('/api/v2/uploads/training/'));
    assert.ok(krecPut);
    assert.equal(krecPut.keepalive, true);
    assert.equal(krecPut.aborted, false);
    assert.ok(krecPut.size > 0 && krecPut.size <= 56 * 1024);
  });

  it('decodes TS .krec (combined mode + markers) in Python, splits >32 log chunks without drops, resends non-keepalive on pagehide, and caps bounded training uploads', async () => {
    // 1. Cross-language TS -> Python parse_krec_v2 round-trip (empty markers + populated markers)
    for (const withMarkers of [false, true]) {
      const hdr: KrecHeader = {
        schemaVersion: 2,
        lifecycle: 'training',
        matchId: 'cross-lang-krec-1',
        attemptId: 1,
        coreBuildId: CORE_BUILD_A,
        romSha256: ROM_SHA,
        sessionSaveHash: null,
        delay: 2,
        playerCount: 2,
        coldBoot: true,
        allPlayersConsented: true,
        checkpointHashMode: 'combined',
        createdAtIso: '2026-12-15T12:00:00Z',
      };
      const rec = new KrecRecorder(hdr);
      rec.recordInput(0, 0, { buttons: 1, lx: 10, ly: -5, cx: 0, cy: 0 });
      rec.recordInput(1, 1, { buttons: 2, lx: -10, ly: 5, cx: 0, cy: 0 });
      rec.recordCheckpoint(1, 0x11112222, 0x33334444);
      rec.recordArrivalSample({
        slot: 1,
        frame: 1,
        input: [2, -10, 5, 0, 0],
        receivedAtMs: 25,
        emulatedFrameAtArrival: 1,
      });
      if (withMarkers) {
        rec.recordMarker('rollback', 1, 'late-input');
        rec.recordMarker('stall', 2);
      }
      const gz = encodeCompressedKrec(rec, 6);
      const pySummaryRaw = execFileSync(
        'python3',
        [
          '-c',
          'import base64,json,sys; from tools.training.dataset import parse_krec_v2; d=parse_krec_v2(base64.b64decode(sys.stdin.read())); print(json.dumps({"records":len(d.records),"checkpoints":len(d.checkpoints),"arrivals":len(d.arrival_samples),"markers":list(d.markers),"mode":d.header.get("checkpointHashMode")}))',
        ],
        {
          input: Buffer.from(gz).toString('base64'),
          encoding: 'utf8',
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: '.' },
        },
      );
      const PySummarySchema = z.object({
        records: z.number(),
        checkpoints: z.number(),
        arrivals: z.number(),
        markers: z.array(z.object({ kind: z.string(), frame: z.number(), detail: z.string().optional() })),
        mode: z.string().optional(),
      });
      const parsedPy = PySummarySchema.parse(JSON.parse(pySummaryRaw));
      assert.equal(parsedPy.records, 2);
      assert.equal(parsedPy.checkpoints, 1);
      assert.equal(parsedPy.arrivals, 1);
      assert.equal(parsedPy.mode, 'combined');
      assert.equal(parsedPy.markers.length, withMarkers ? 2 : 0);
      if (withMarkers) assert.equal(parsedPy.markers[0]?.kind, 'rollback');
    }

    // 2. >32 alternating log/audit chunks split across batches without dropping earlier entries
    const sentLogBatches: Array<{ chunks: Array<{ entries: string[] }> }> = [];
    const ChunkBatchSchema = z.object({
      chunks: z.array(z.object({ entries: z.array(z.string()) })),
    });
    const splitBatcher = createObservabilityBatcher({
      roomId: 'R-CHUNKS',
      flushIntervalMs: 0,
      getReconnectToken: () => 'tok-chunks',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        if (url.endsWith('/session-logs') && typeof init?.body === 'string') {
          sentLogBatches.push(ChunkBatchSchema.parse(JSON.parse(init.body)));
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    cleanups.push(() => splitBatcher.dispose());
    splitBatcher.setSessionContext({ matchId: 'M-CHUNKS', attemptId: 1, slot: 0, mode: 'rollback' });
    for (let i = 0; i < 40; i += 1) {
      splitBatcher.enqueueLog(`line-${i}`, i % 2 === 0 ? 'log' : 'audit');
    }
    await splitBatcher.flush();
    assert.ok(sentLogBatches.length >= 2);
    for (const batch of sentLogBatches) assert.ok(batch.chunks.length <= 32);
    const deliveredLines = sentLogBatches.flatMap((b) => b.chunks.flatMap((c) => c.entries));
    assert.equal(deliveredLines.length, 40);
    assert.equal(deliveredLines[0], 'line-0');
    assert.equal(deliveredLines[39], 'line-39');

    // 3. Small (<= 16 KiB) in-flight desync/client-events use keepalive:true and skip pagehide (no duplicate rows);
    //    oversized (> 16 KiB) in-flight client-events omit keepalive and DO resend via pagehide
    const smallReqs: Array<{ url: string; keepalive: boolean | undefined; body: string }> = [];
    const smallUnblockers: Array<() => void> = [];
    const smallExitBatcher = createObservabilityBatcher({
      roomId: 'R-EXIT-SMALL',
      flushIntervalMs: 0,
      getReconnectToken: () => 'tok-small',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const body = typeof init?.body === 'string' ? init.body : '';
        smallReqs.push({ url, keepalive: init?.keepalive, body });
        await new Promise<void>((res) => {
          smallUnblockers.push(res);
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    cleanups.push(() => smallExitBatcher.dispose());
    smallExitBatcher.recordDesyncEvent({
      matchId: 'M-SMALL',
      attemptId: 1,
      frame: 42,
      slot: 0,
      field: 'rdram',
      trigger: 'auto',
    });
    smallExitBatcher.enqueueClientEvent({ type: 'small-in-flight', matchId: 'M-SMALL' });
    const smallFlush = smallExitBatcher.flush();
    await new Promise((r) => setTimeout(r, 5));
    // Unblock desync so client-events is also in flight when pagehide fires
    smallUnblockers.shift()?.();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(smallReqs.length, 2);
    assert.equal(smallReqs[0]?.keepalive, true);
    assert.equal(smallReqs[1]?.keepalive, true);
    smallExitBatcher.flushOnPageHide();
    // Neither small in-flight report was duplicated by flushOnPageHide
    assert.equal(smallReqs.length, 2);
    for (const unlock of smallUnblockers) unlock();
    await smallFlush;

    const largeReqs: Array<{ keepalive: boolean | undefined; body: string }> = [];
    const largeUnblockers: Array<() => void> = [];
    const largeExitBatcher = createObservabilityBatcher({
      roomId: 'R-EXIT-LARGE',
      flushIntervalMs: 0,
      getReconnectToken: () => 'tok-large',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const body = typeof init?.body === 'string' ? init.body : '';
        largeReqs.push({ keepalive: init?.keepalive, body });
        if (url.endsWith('/client-events') && init?.keepalive !== true) {
          await new Promise<void>((res) => {
            largeUnblockers.push(res);
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    cleanups.push(() => largeExitBatcher.dispose());
    const padMeta = 'm'.repeat(1000);
    for (let i = 0; i < 20; i += 1) {
      largeExitBatcher.enqueueClientEvent({
        type: i === 0 ? 'large-in-flight' : `large-${i}`,
        matchId: 'M-LARGE',
        meta: { pad: padMeta },
      });
    }
    const largeFlush = largeExitBatcher.flush();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(largeReqs.length, 1);
    assert.notEqual(largeReqs[0]?.keepalive, true);
    largeExitBatcher.flushOnPageHide();
    assert.equal(
      largeReqs.some((r) => r.keepalive === true && r.body.includes('large-in-flight')),
      true,
    );
    for (const unlock of largeUnblockers) unlock();
    await largeFlush;

    // 4. encodeBoundedTrainingGz enforces maxGzBytes strictly even when local records follow last remote sample
    const trainHdr: KrecHeader = {
      schemaVersion: 2,
      lifecycle: 'training',
      matchId: 'M-BOUND',
      attemptId: 1,
      coreBuildId: CORE_BUILD_A,
      romSha256: ROM_SHA,
      sessionSaveHash: null,
      delay: 2,
      playerCount: 2,
      coldBoot: true,
      allPlayersConsented: true,
      createdAtIso: '2026-12-15T12:00:00Z',
    };
    const bigRec = new KrecRecorder(trainHdr, { maxRecords: 4000 });
    for (let f = 0; f < 40; f += 1) {
      const lx = ((f * 17) % 120) - 60;
      const ly = ((f * 29) % 120) - 60;
      const buttons = (f * 131) & 0xffff;
      bigRec.recordInput(f, 1, { buttons, lx, ly, cx: 0, cy: 0 });
      bigRec.recordArrivalSample({
        slot: 1,
        frame: f,
        input: [buttons, lx, ly, 0, 0],
        receivedAtMs: f * 16,
        emulatedFrameAtArrival: f,
      });
    }
    for (let f = 40; f < 900; f += 1) {
      bigRec.recordInput(f, 0, {
        buttons: (f * 257) & 0xffff,
        lx: ((f * 37) % 160) - 80,
        ly: ((f * 53) % 160) - 80,
        cx: ((f * 11) % 60) - 30,
        cy: ((f * 19) % 60) - 30,
      });
    }
    const capped = encodeBoundedTrainingGz(bigRec, trainHdr, 2048);
    assert.ok(capped.byteLength <= 2048, `Expected <= 2048 bytes, got ${capped.byteLength}`);
    assert.throws(() => encodeBoundedTrainingGz(bigRec, trainHdr, 64), /exceeds keepalive cap/);

    // 5. flushOnPageHide subtracts in-flight keepalive bytes so combined browser keepalive usage <= budgetCap
    const capReqs: Array<{ url: string; keepalive: boolean | undefined; bytes: number }> = [];
    const capUnblockers: Array<() => void> = [];
    const capBatcher = createObservabilityBatcher({
      roomId: 'R-BUDGET',
      flushIntervalMs: 0,
      pagehideBudgetBytes: 14_000,
      getReconnectToken: () => 'tok-cap',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const raw = typeof init?.body === 'string' ? init.body : '';
        capReqs.push({ url, keepalive: init?.keepalive, bytes: Buffer.byteLength(raw) });
        if (url.endsWith('/client-events')) {
          await new Promise<void>((res) => {
            capUnblockers.push(res);
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    cleanups.push(() => capBatcher.dispose());
    capBatcher.setSessionContext({ matchId: 'M-CAP', attemptId: 1, slot: 0, mode: 'rollback' });
    capBatcher.enqueueClientEvent({ type: 'in-flight-keepalive', matchId: 'M-CAP', meta: { pad: 'k'.repeat(9_500) } });
    const capFlush = capBatcher.flush();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(capReqs.length, 1);
    assert.equal(capReqs[0]?.keepalive, true);
    const inflightBytes = capReqs[0]?.bytes ?? 0;
    assert.ok(inflightBytes > 9_000 && inflightBytes <= 14_000);
    for (let i = 0; i < 6; i += 1) capBatcher.enqueueLog(`log-${i}-${'z'.repeat(1_400)}`);
    const exitReport = capBatcher.flushOnPageHide();
    assert.ok(
      exitReport.bytesUsed <= 14_000 - inflightBytes,
      `Combined keepalive bytes exceeded cap: ${inflightBytes} + ${exitReport.bytesUsed}`,
    );
    const exitLogReqs = capReqs.filter((r) => r.url.endsWith('/session-logs'));
    assert.equal(exitLogReqs.length, 1);
    assert.ok((exitLogReqs[0]?.bytes ?? 0) <= 14_000 - inflightBytes);
    for (const unlock of capUnblockers) unlock();
    await capFlush;
  });
});
