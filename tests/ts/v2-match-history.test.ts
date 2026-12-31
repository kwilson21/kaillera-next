import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'fflate';
import type { RoomMatchSummary } from '../../shared/protocol/match-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { parseRmgkKrec } from '../../web/play/krec-classic.ts';
import { KrecRecorder } from '../../web/play/krec-v2.ts';
import { mountMatchHistoryBinder } from '../../web/play/match-history-binder.ts';
import { createMatchKrecStore, snapshotAndMaybeUploadMatchKrec } from '../../web/play/match-krec-store.ts';
import { mountPlayObservability } from '../../web/play/observability-wiring.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CORE_BUILD_ID = 'a'.repeat(64);
const ROM_SHA = 'b'.repeat(64);

function makeRoomView(overrides: Partial<RoomView> = {}): RoomView {
  return {
    roomId: 'ROOM99',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: true,
    roomOwnerId: 'p1',
    matchHostSlot: 0,
    attemptId: 1,
    delay: 2,
    gameId: 'ssb64',
    romSha256: ROM_SHA,
    romName: 'Super Smash Bros. (U)',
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

class FakeHistoryNode extends EventTarget {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: FakeHistoryNode[] = [];
  id = '';
  className = '';
  type = '';
  hidden = false;
  disabled = false;
  textContent: string | null = '';

  constructor(tagName: string) {
    super();
    this.tagName = tagName.toUpperCase();
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === 'hidden') this.hidden = true;
  }
  getAttribute(name: string): string | null {
    return name === 'hidden' && this.hidden ? '' : (this.attrs.get(name) ?? null);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'hidden') this.hidden = false;
  }
  append(...nodes: FakeHistoryNode[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: FakeHistoryNode[]): void {
    this.children.length = 0;
    this.children.push(...nodes);
  }
}

function makeFakeHistoryDoc() {
  const root = new FakeHistoryNode('div');
  root.id = PLAY_IDS.matchHistory;
  const count = new FakeHistoryNode('span');
  count.id = PLAY_IDS.matchHistoryCount;
  const list = new FakeHistoryNode('ul');
  list.id = PLAY_IDS.matchHistoryList;
  list.hidden = true;
  const empty = new FakeHistoryNode('p');
  empty.id = PLAY_IDS.matchHistoryEmpty;

  const byId = new Map<string, FakeHistoryNode>([
    [PLAY_IDS.matchHistory, root],
    [PLAY_IDS.matchHistoryCount, count],
    [PLAY_IDS.matchHistoryList, list],
    [PLAY_IDS.matchHistoryEmpty, empty],
  ]);

  // SAFETY: test double Document supplies only getElementById and createElement used by match-history-binder.
  const doc = Object.assign(Object.create(null) satisfies object as Document, {
    getElementById: (id: string): FakeHistoryNode | null => byId.get(id) ?? null,
    createElement: (tag: string): FakeHistoryNode => new FakeHistoryNode(tag),
  });
  return { doc, root, count, list, empty };
}

function deferResponse() {
  let resolve!: (res: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('M3 MatchKrecStore, MatchHistoryBinder, R1 & R4 UI contracts', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('MatchKrecStore enforces LRU maxMatches & maxBytes bounds and extracts raw KRC1', () => {
    const store = createMatchKrecStore({ maxMatches: 2, maxBytes: 120 });
    const mkEntry = (attemptId: number, size: number) => ({
      attemptId,
      matchId: `R1-${attemptId}`,
      mode: 'rollback' as const,
      romSha256: ROM_SHA,
      gameName: 'Smash 64',
      coldBoot: true,
      truncated: false,
      allPlayersConsented: true,
      anyContributorWithdrawn: false,
      gzBytes: new Uint8Array(size).fill(attemptId),
      createdAtMs: attemptId * 1000,
    });

    assert.equal(store.put(mkEntry(1, 50)), true);
    assert.equal(store.put(mkEntry(2, 50)), true);
    assert.ok(store.get(1)); // refreshes LRU order so 2 is now oldest
    assert.equal(store.put(mkEntry(3, 50)), true);
    assert.deepEqual([store.has(1), store.has(2), store.has(3)], [true, false, true]);
    assert.equal(store.put(mkEntry(4, 121)), false); // exceeds maxBytes alone
    assert.equal(store.getStats().totalBytes, 100);

    // Real gzipped bytes extract cleanly via extractRawKrec
    const gz = gzipSync(new Uint8Array([0x4b, 0x52, 0x43, 0x31]));
    store.put({ ...mkEntry(5, gz.byteLength), gzBytes: gz });
    assert.deepEqual(store.extractRawKrec(5), new Uint8Array([0x4b, 0x52, 0x43, 0x31]));
    assert.equal(store.markFinalized(5), true);
    assert.equal(store.markFinalized(5), false);
  });

  it('snapshots once per attempt across host onEndMatch, guest playing->lobby, attempt switch, and dispose while enforcing D15 R2 gating', async () => {
    const postedUploads: Array<{ url: string; contentType: string | null; auth: string | null; body: Uint8Array }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url === '/core/core-manifest.json') {
        return new Response(JSON.stringify({ coreBuildId: CORE_BUILD_ID }), { status: 200 });
      }
      if (url.includes('/matches/') && url.endsWith('/krec') && init?.method === 'POST') {
        const headers = new Headers(init.headers);
        const body = init.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array();
        postedUploads.push({
          url,
          contentType: headers.get('content-type'),
          auth: headers.get('authorization'),
          body,
        });
        return new Response(
          JSON.stringify({ ok: true, objectKey: 'shared/x/replay.krec.gz', sizeBytes: body.byteLength }),
          {
            status: 201,
          },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const obs = mountPlayObservability({
      roomId: 'ROOM99',
      fetchImpl: mockFetch,
      launchCoreBuildId: CORE_BUILD_ID,
      getReconnectToken: () => 'recon-tok-1',
      getLocalSlot: () => 0,
      sendTrainingConsent: () => true,
    });
    cleanups.push(() => obs.dispose());

    // 1. Host onEndMatch snapshots before activeAttemptId resets and uploads to R2 when D15-eligible
    obs.syncRoomView(makeRoomView({ attemptId: 1, state: 'playing' }));
    obs.onLocalInput(1, 0, 2, [{ buttons: 0x8000, lx: 15, ly: -10, cx: 0, cy: 0 }]);
    obs.onEndMatch();
    obs.syncRoomView(makeRoomView({ attemptId: 1, state: 'lobby' })); // must not double-snapshot/upload
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(obs.matchKrecStore.has(1), true);
    const raw1 = obs.matchKrecStore.extractRawKrec(1);
    assert.ok(raw1);
    const parsed1 = parseRmgkKrec(raw1);
    assert.equal(parsed1.magic, 'KRC1');
    assert.equal(JSON.parse(parsed1.metadataJson ?? '{}').attemptId, 1);
    assert.equal(postedUploads.length, 1);
    assert.equal(postedUploads[0]?.url, '/api/v2/rooms/ROOM99/matches/1/krec');
    assert.equal(postedUploads[0]?.contentType, 'application/gzip');
    assert.equal(postedUploads[0]?.auth, 'Bearer recon-tok-1');

    // 2. Guest/alarm playing -> lobby snapshots locally even on declined consent + warm boot, WITHOUT uploading to R2
    obs.syncRoomView(
      makeRoomView({
        attemptId: 2,
        state: 'playing',
        seats: makeRoomView().seats.map((s) => (s.slot === 1 ? { ...s, trainingConsent: 'declined' } : s)),
      }),
    );
    obs.onRestoredSnapshot();
    obs.onLocalInput(2, 0, 1, [{ buttons: 0x4000, lx: 0, ly: 0, cx: 0, cy: 0 }]);
    obs.syncRoomView(makeRoomView({ attemptId: 2, state: 'lobby' }));
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(obs.matchKrecStore.has(2), true);
    assert.equal(obs.matchKrecStore.get(2)?.coldBoot, false);
    assert.equal(postedUploads.length, 1, 'warm-boot/unconsented attempt must NOT upload to R2');

    // 3. attemptId change snapshots previous attempt BEFORE startAttempt overwrites recorder
    obs.syncRoomView(makeRoomView({ attemptId: 3, state: 'playing' }));
    obs.onLocalInput(3, 0, 0, [{ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }]);
    obs.syncRoomView(makeRoomView({ attemptId: 4, state: 'playing' }));
    obs.onLocalInput(4, 0, 0, [{ buttons: 2, lx: 0, ly: 0, cx: 0, cy: 0 }]);
    assert.equal(obs.matchKrecStore.has(3), true);

    // 4. dispose() snapshots active attempt 4 if not yet snapshotted
    obs.dispose();
    assert.equal(obs.matchKrecStore.has(4), true);

    // 5. Truncated recording stores locally with truncated=true but blocks R2 upload; streaming skips both
    const store2 = createMatchKrecStore();
    const truncRec = new KrecRecorder(
      {
        schemaVersion: 2,
        lifecycle: 'diagnostics',
        matchId: 'R2-10',
        attemptId: 10,
        coreBuildId: CORE_BUILD_ID,
        romSha256: ROM_SHA,
        sessionSaveHash: null,
        delay: 1,
        playerCount: 2,
        coldBoot: true,
        allPlayersConsented: true,
        createdAtIso: '2026-12-16T22:00:00.000Z',
      },
      { maxRecords: 2 },
    );
    for (let f = 0; f < 4; f += 1) truncRec.recordInput(f, 0, { buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 });
    let r2Calls = 0;
    const resTrunc = snapshotAndMaybeUploadMatchKrec({
      store: store2,
      recorder: truncRec,
      attemptId: 10,
      matchId: 'R2-10',
      mode: 'rollback',
      romSha256: ROM_SHA,
      delay: 1,
      playerCount: 2,
      localSlot: 0,
      coreBuildId: CORE_BUILD_ID,
      coldBoot: true,
      recordsTruncated: false,
      allPlayersConsented: true,
      anyContributorWithdrawn: false,
      gameName: 'Smash 64',
      playerNames: ['Host', 'Guest'],
      sessionSaveBytes: null,
      roomId: 'R2',
      fetchImpl: async () => {
        r2Calls += 1;
        return new Response('{}', { status: 201 });
      },
      getReconnectToken: () => 'tok',
    });
    assert.equal(resTrunc.snapshotted, true);
    assert.equal(await resTrunc.uploadPromise, false);
    assert.equal(store2.get(10)?.truncated, true);
    assert.equal(r2Calls, 0);

    const resStream = snapshotAndMaybeUploadMatchKrec({
      store: store2,
      recorder: truncRec,
      attemptId: 11,
      matchId: 'R2-11',
      mode: 'streaming',
      romSha256: ROM_SHA,
      delay: 0,
      playerCount: 2,
      localSlot: 0,
      coreBuildId: CORE_BUILD_ID,
      coldBoot: true,
      recordsTruncated: false,
      allPlayersConsented: true,
      anyContributorWithdrawn: false,
      gameName: 'Smash 64',
      playerNames: ['Host', 'Guest'],
      sessionSaveBytes: null,
      roomId: 'R2',
      fetchImpl: async () => new Response('{}', { status: 201 }),
      getReconnectToken: () => 'tok',
    });
    assert.equal(resStream.snapshotted, false);
    assert.equal(store2.has(11), false);
  });

  it('MatchHistoryBinder renders match rows, exports local & server .krec, and handles 404 expiry gracefully', async () => {
    const { doc, count, list, empty } = makeFakeHistoryDoc();
    const store = createMatchKrecStore();
    const rec = new KrecRecorder({
      schemaVersion: 2,
      lifecycle: 'diagnostics',
      matchId: 'ROOM99-1',
      attemptId: 1,
      coreBuildId: CORE_BUILD_ID,
      romSha256: ROM_SHA,
      sessionSaveHash: null,
      delay: 2,
      playerCount: 2,
      coldBoot: true,
      allPlayersConsented: false,
      createdAtIso: '2026-12-16T22:00:00.000Z',
    });
    rec.recordInput(0, 0, { buttons: 0x8000, lx: 0, ly: 0, cx: 0, cy: 0 });
    snapshotAndMaybeUploadMatchKrec({
      store,
      recorder: rec,
      attemptId: 1,
      matchId: 'ROOM99-1',
      mode: 'rollback',
      romSha256: ROM_SHA,
      delay: 2,
      playerCount: 2,
      localSlot: 0,
      coreBuildId: CORE_BUILD_ID,
      coldBoot: false,
      recordsTruncated: false,
      allPlayersConsented: false,
      anyContributorWithdrawn: false,
      gameName: 'Super Smash Bros.',
      playerNames: ['Host', 'Guest'],
      sessionSaveBytes: null,
      roomId: 'ROOM99',
      fetchImpl: async () => new Response('{}', { status: 201 }),
      getReconnectToken: () => 'tok',
    });

    const matchesPayload: RoomMatchSummary[] = [
      {
        attemptId: 3,
        matchId: 'ROOM99-3',
        mode: 'streaming',
        delay: 0,
        gameId: 'ssb64',
        gameTitle: 'Smash 64',
        romSha256: ROM_SHA,
        romName: 'ssb64.z64',
        players: [{ slot: 0, name: 'Host' }],
        startedAtMs: 3000,
        endedAtMs: 13000,
        status: 'ended',
        winnerSlot: null,
        finalFrame: null,
        krecAvailable: false,
        krecUnavailableReason: 'Streaming matches do not produce .krec replays',
      },
      {
        attemptId: 2,
        matchId: 'ROOM99-2',
        mode: 'rollback',
        delay: 2,
        gameId: 'ssb64',
        gameTitle: 'Smash 64',
        romSha256: ROM_SHA,
        romName: 'ssb64.z64',
        players: [
          { slot: 0, name: 'Host' },
          { slot: 1, name: 'Guest' },
        ],
        startedAtMs: 2000,
        endedAtMs: 67000,
        status: 'settled',
        winnerSlot: 0,
        finalFrame: 3900,
        krecAvailable: true,
      },
      {
        attemptId: 1,
        matchId: 'ROOM99-1',
        mode: 'rollback',
        delay: 2,
        gameId: 'ssb64',
        gameTitle: 'Smash 64',
        romSha256: ROM_SHA,
        romName: 'ssb64.z64',
        players: [
          { slot: 0, name: 'Host' },
          { slot: 1, name: 'Guest' },
        ],
        startedAtMs: 1000,
        endedAtMs: 6000,
        status: 'ended',
        winnerSlot: null,
        finalFrame: null,
        krecAvailable: false,
      },
    ];

    let krecStatus = 200;
    const requests: string[] = [];
    const downloads: Array<{ matchId: string; bytes: Uint8Array }> = [];
    const toasts: Array<{ msg: string; tone: string | undefined }> = [];
    const serverBytes = new Uint8Array([0x4b, 0x52, 0x43, 0x31, 9, 8, 7]);

    const binder = mountMatchHistoryBinder({
      doc,
      roomId: 'ROOM99',
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : String(input);
        requests.push(url);
        if (url === '/api/v2/rooms/ROOM99/matches') {
          return new Response(JSON.stringify({ roomId: 'ROOM99', matches: matchesPayload }), { status: 200 });
        }
        if (url === '/api/v2/rooms/ROOM99/matches/2/krec') {
          return krecStatus === 200
            ? new Response(serverBytes, { status: 200 })
            : new Response(JSON.stringify({ error: 'expired' }), { status: 404 });
        }
        return new Response('nope', { status: 404 });
      },
      matchKrecStore: store,
      getAuthToken: () => 'spec-or-recon-tok',
      onToast: (msg, tone) => toasts.push({ msg, tone }),
      onDownload: (matchId, rawBytes) => downloads.push({ matchId, bytes: rawBytes }),
    });
    cleanups.push(() => binder.dispose());

    // Initial state before any attempt has run must not hit network
    binder.syncRoomView(makeRoomView({ attemptId: 0, state: 'lobby' }));
    assert.equal(requests.length, 0);
    assert.equal(count.textContent, '0');
    assert.equal(empty.hidden, false);
    assert.equal(list.hidden, true);

    // Transition into lobby after attempt 3 refreshes match list
    binder.syncRoomView(makeRoomView({ attemptId: 3, state: 'playing' }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(count.textContent, '3');
    assert.equal(empty.hidden, true);
    assert.equal(list.hidden, false);
    assert.equal(list.children.length, 3);

    const streamBtn = list.children[0]!.children[1]!;
    const serverBtn = list.children[1]!.children[1]!;
    const localWarmBtn = list.children[2]!.children[1]!;
    assert.equal(streamBtn.disabled, true);
    assert.equal(serverBtn.disabled, false);
    assert.equal(localWarmBtn.disabled, false);
    assert.match(localWarmBtn.getAttribute('title') ?? '', /warm-boot/i);

    // Clicking local warm-boot row exports directly from MatchKrecStore without network fetch
    const reqCountBeforeLocal = requests.length;
    localWarmBtn.dispatchEvent(new Event('click'));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(requests.length, reqCountBeforeLocal);
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0]?.matchId, 'ROOM99-1');
    assert.equal(parseRmgkKrec(downloads[0]!.bytes).magic, 'KRC1');

    // Clicking server-only row fetches GET .../krec with Bearer token
    serverBtn.dispatchEvent(new Event('click'));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(downloads.length, 2);
    assert.deepEqual(downloads[1]?.bytes, serverBytes);

    // 404 from server disables button and emits warning toast
    krecStatus = 404;
    serverBtn.dispatchEvent(new Event('click'));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(serverBtn.disabled, true);
    assert.match(serverBtn.getAttribute('title') ?? '', /expired/i);
    assert.equal(toasts.at(-1)?.tone, 'warn');
  });

  it('preserves pending warm-boot, latches mid-match declined consent, snapshots on pagehide, resolves coreBuildId, and orders matchHistory sync after snapshot', async () => {
    const uploads: Array<{ url: string; keepalive: boolean }> = [];
    let manifestCalls = 0;
    let matchesCalls = 0;
    const { doc, list } = makeFakeHistoryDoc();
    let seenStoreAtRefresh = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url === '/core/core-manifest.json') {
        manifestCalls += 1;
        return new Response(JSON.stringify({ coreBuildId: CORE_BUILD_ID }), { status: 200 });
      }
      if (url.endsWith('/matches')) {
        matchesCalls += 1;
        seenStoreAtRefresh = obs.matchKrecStore.has(1) || obs.matchKrecStore.has(2) || obs.matchKrecStore.has(3);
        const matches: RoomMatchSummary[] = [
          {
            attemptId: 1,
            matchId: 'ROOM99-1',
            mode: 'rollback',
            delay: 2,
            gameId: 'ssb64',
            gameTitle: 'Smash 64',
            romSha256: ROM_SHA,
            romName: 'ssb64.z64',
            players: [{ slot: 0, name: 'Host' }],
            startedAtMs: 1000,
            endedAtMs: 4000,
            status: 'ended',
            winnerSlot: null,
            finalFrame: null,
            krecAvailable: false,
            krecUnavailableReason: 'Replay export requires a cold-boot match',
          },
        ];
        return new Response(JSON.stringify({ roomId: 'ROOM99', matches }), { status: 200 });
      }
      if (url.endsWith('/krec') && init?.method === 'POST') {
        uploads.push({ url, keepalive: init.keepalive === true });
        return new Response('{}', { status: 409 });
      }
      return new Response('{}', { status: 200 });
    };

    const obs = mountPlayObservability({
      doc,
      roomId: 'ROOM99',
      fetchImpl: mockFetch,
      getReconnectToken: () => 'recon-tok-2',
      getLocalSlot: () => 0,
      sendTrainingConsent: () => true,
    });
    cleanups.push(() => obs.dispose());

    // 1. onRestoredSnapshot() called in lobby BEFORE playing attempt starts must survive startAttempt
    obs.onRestoredSnapshot();
    obs.syncRoomView(makeRoomView({ attemptId: 1, state: 'playing' }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(obs.krec.getAttemptState().coldBoot, false);

    obs.onLocalInput(1, 0, 1, [{ buttons: 0x8000, lx: 0, ly: 0, cx: 0, cy: 0 }]);
    obs.syncRoomView(makeRoomView({ attemptId: 1, state: 'lobby' }));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(obs.matchKrecStore.has(1), true);
    assert.equal(obs.matchKrecStore.get(1)?.coldBoot, false);
    assert.equal(seenStoreAtRefresh, true, 'matchHistory.syncRoomView must run AFTER snapshotCurrentAttempt');
    assert.equal(list.children[0]?.children[1]?.disabled, false);

    // 2. Declined player leaving mid-match keeps allPlayersConsented latched false for that attempt
    obs.syncRoomView(
      makeRoomView({
        attemptId: 2,
        state: 'playing',
        seats: makeRoomView().seats.map((s) => (s.slot === 1 ? { ...s, trainingConsent: 'declined' } : s)),
      }),
    );
    assert.equal(obs.krec.getAttemptState().allPlayersConsented, false);
    // Declined player leaves mid-match -> only consented host remains
    obs.syncRoomView(
      makeRoomView({
        attemptId: 2,
        state: 'playing',
        seats: makeRoomView().seats.map((s) =>
          s.slot === 1 ? { ...s, pid: null, name: null, connected: false, trainingConsent: 'unknown' } : s,
        ),
      }),
    );
    assert.equal(obs.krec.getAttemptState().allPlayersConsented, false);
    obs.onLocalInput(2, 0, 1, [{ buttons: 0x8000, lx: 0, ly: 0, cx: 0, cy: 0 }]);
    obs.syncRoomView(makeRoomView({ attemptId: 2, state: 'lobby' }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(obs.matchKrecStore.get(2)?.allPlayersConsented, false);
    assert.equal(uploads.length, 0, 'latched declined consent must prevent R2 upload');

    // 3. Next cold-boot attempt resets latched decline, resolves coreBuildId, and snapshots on pagehide
    obs.syncRoomView(
      makeRoomView({
        attemptId: 3,
        state: 'playing',
        seats: makeRoomView().seats.map((s) =>
          s.slot === 1 ? { ...s, pid: null, name: null, connected: false, trainingConsent: 'unknown' } : s,
        ),
      }),
    );
    assert.equal(obs.krec.getAttemptState().allPlayersConsented, true);
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(manifestCalls >= 1, 'startAttempt should proactively resolve coreBuildId for D15-eligible attempt');
    obs.onLocalInput(3, 0, 1, [{ buttons: 0x8000, lx: 0, ly: 0, cx: 0, cy: 0 }]);
    obs.onPageHide();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(obs.matchKrecStore.has(3), true);
    const raw3 = obs.matchKrecStore.extractRawKrec(3);
    assert.ok(raw3);
    assert.equal(JSON.parse(parseRmgkKrec(raw3).metadataJson ?? '{}').coreBuildId, CORE_BUILD_ID);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0]?.keepalive, true);
    // 409 upload conflict still triggers onMatchKrecUploaded -> matchHistory refresh
    assert.ok(matchesCalls >= 2);
  });

  it('polls boundedly for pending server .krec, handles 403/re-render during in-flight export, and guards concurrent toolbar export', async () => {
    const { doc, list } = makeFakeHistoryDoc();
    const store = createMatchKrecStore();
    let pollStep = 0;
    let exportCalls = 0;
    const krecDeferred = deferResponse();
    const toasts: Array<{ msg: string; tone: string | undefined }> = [];

    const pendingMatch: RoomMatchSummary = {
      attemptId: 10,
      matchId: 'ROOM99-10',
      mode: 'rollback',
      delay: 2,
      gameId: 'ssb64',
      gameTitle: 'Smash 64',
      romSha256: ROM_SHA,
      romName: 'ssb64.z64',
      players: [{ slot: 0, name: 'Host' }],
      startedAtMs: 1000,
      endedAtMs: 5000,
      status: 'ended',
      winnerSlot: null,
      finalFrame: null,
      krecAvailable: false,
    };

    const binder = mountMatchHistoryBinder({
      doc,
      roomId: 'ROOM99',
      pollIntervalMs: 15,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : String(input);
        if (url === '/api/v2/rooms/ROOM99/matches') {
          pollStep += 1;
          const ready = pollStep >= 2;
          return new Response(
            JSON.stringify({
              roomId: 'ROOM99',
              matches: [{ ...pendingMatch, krecAvailable: ready }],
            }),
            { status: 200 },
          );
        }
        if (url === '/api/v2/rooms/ROOM99/matches/10/krec') {
          exportCalls += 1;
          if (exportCalls === 1) {
            return await krecDeferred.promise;
          }
          return new Response('{}', { status: 403 });
        }
        return new Response('{}', { status: 404 });
      },
      matchKrecStore: store,
      getAuthToken: () => 'tok-1',
      onToast: (msg, tone) => toasts.push({ msg, tone }),
      onDownload: () => {},
    });
    cleanups.push(() => binder.dispose());

    // Enter lobby -> initial fetch returns pending -> bounded poll flips krecAvailable -> true on tick 2
    binder.syncRoomView(makeRoomView({ attemptId: 10, state: 'playing' }));
    binder.syncRoomView(makeRoomView({ attemptId: 10, state: 'lobby' }));
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(pollStep >= 2);
    const firstBtn = list.children[0]?.children[1];
    assert.equal(firstBtn?.disabled, false);

    // Start in-flight export, refresh() re-renders rows mid-flight -> new button stays disabled until completion
    const inflight = binder.exportMatch(10);
    await binder.refresh();
    const rerenderedBtn = list.children[0]?.children[1];
    assert.notEqual(rerenderedBtn, firstBtn);
    assert.equal(rerenderedBtn?.disabled, true);
    krecDeferred.resolve(new Response(new Uint8Array([0x4b, 0x52, 0x43, 0x31]), { status: 200 }));
    assert.equal(await inflight, true);
    assert.equal(rerenderedBtn?.disabled, false);

    // 403 triggers warning toast + background refresh
    const before403 = pollStep;
    assert.equal(await binder.exportMatch(10), false);
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(pollStep > before403);
    assert.equal(toasts.at(-1)?.tone, 'warn');

    // Concurrent toolbar exportSharedReplay is rejected with export-in-flight
    const uploadDeferred = deferResponse();
    const obs = mountPlayObservability({
      roomId: 'ROOM99',
      launchCoreBuildId: CORE_BUILD_ID,
      getReconnectToken: () => 'tok',
      getLocalSlot: () => 0,
      sendTrainingConsent: () => true,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : String(input);
        if (url.includes('/upload-url')) {
          return await uploadDeferred.promise;
        }
        return new Response('{}', { status: 200 });
      },
    });
    cleanups.push(() => obs.dispose());
    obs.syncRoomView(makeRoomView({ attemptId: 1, state: 'playing' }));
    obs.onLocalInput(1, 0, 1, [{ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }]);
    const firstExport = obs.krec.exportSharedReplay();
    const secondExport = await obs.krec.exportSharedReplay();
    assert.equal(secondExport.uploaded, false);
    assert.equal(secondExport.reason, 'export-in-flight');
    uploadDeferred.resolve(new Response('{}', { status: 500 }));
    await firstExport;
  });

  it('play-v2.html & play-v2.css satisfy Concept A tabbed lobby dock, Style 1 custom select, R1 menu, and strict CSP/LOC constraints', () => {
    const html = readFileSync(resolve(ROOT, 'web/play/play-v2.html'), 'utf8');
    const css = readFileSync(resolve(ROOT, 'web/play/play-v2.css'), 'utf8');

    assert.equal((html.match(/class="overlay-card"/g) ?? []).length, 1);
    const tabs = [...html.matchAll(/data-lobby-tab="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(tabs, ['play', 'matches', 'settings']);
    const panels = [...html.matchAll(/data-lobby-panel="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(panels, ['play', 'matches', 'settings']);
    const groupHeaders = [...html.matchAll(/<h3 class="[^"]*section-title[^"]*">([^<]+)<\/h3>/g)].map((m) => m[1]);
    assert.deepEqual(groupHeaders, ['Match Setup', 'Matches &amp; Replays', 'Controls', 'Privacy &amp; Diagnostics']);
    assert.match(html, /class="card-section v2-lobby-group kn-lobby-panel"/);
    assert.ok(html.includes(`<div id="${PLAY_IDS.hostControls}" hidden>`));
    assert.ok(html.includes(`<div id="${PLAY_IDS.inputPredictorSetting}" hidden>`));

    assert.match(
      css,
      /\.kn-cselect-trigger\s*\{[^}]*color:\s*#f0f2f8 !important;[^}]*-webkit-text-fill-color:\s*#f0f2f8;/s,
    );
    assert.match(css, /\.kn-lobby-tabs\s*\{/);
    assert.match(
      css,
      /#more-dropdown #v2-vgp-visibility\s*\{[^}]*color:\s*#f0f2f8 !important;[^}]*-webkit-text-fill-color:\s*#f0f2f8;/s,
    );
    assert.match(
      css,
      /@media \(pointer: coarse\), \(max-width: 720px\)[\s\S]*#more-dropdown:not\(\.hidden\):not\(\[hidden\]\)/,
    );
    assert.match(css, /white-space:\s*normal;\s*min-width:\s*0;\s*overflow-wrap:\s*anywhere;/);
  });

  it('match history and lobby UI modules satisfy strict CSP and <= 500 LOC constraints', () => {
    for (const rel of [
      'web/play/custom-select.ts',
      'web/play/lobby-tabs-binder.ts',
      'web/play/match-krec-store.ts',
      'web/play/match-history-binder.ts',
      'web/play/krec-runtime.ts',
      'web/play/observability-wiring.ts',
      'web/play/index.ts',
    ]) {
      const src = readFileSync(resolve(ROOT, rel), 'utf8');
      assert.ok(src.split('\n').length <= 500, `${rel} must remain <= 500 LOC`);
      assert.equal(/\bsetTimeout\s*\(/.test(src), false, `${rel} must not use setTimeout`);
      assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false, `${rel} must not use innerHTML`);
      assert.equal(/\.style\b|style\s*=/.test(src), false, `${rel} must not use inline styles`);
      assert.equal(/\bwindow\.[A-Za-z_$]/.test(src), false, `${rel} must not use window.*`);
    }
  });

  it('keeps declined consent latched across playing->lobby and onEndMatch for exportSharedReplay and toolbar button', async () => {
    const uploads: string[] = [];
    const toolbarBtn = new FakeHistoryNode('button');
    toolbarBtn.id = PLAY_IDS.toolbarExportKrec;
    // SAFETY: test double Document supplies only getElementById for toolbar export button verification.
    const doc = Object.assign(Object.create(null) satisfies object as Document, {
      getElementById: (id: string): FakeHistoryNode | null => (id === PLAY_IDS.toolbarExportKrec ? toolbarBtn : null),
    });

    const obs = mountPlayObservability({
      doc,
      roomId: 'ROOM99',
      launchCoreBuildId: CORE_BUILD_ID,
      getReconnectToken: () => 'recon-tok-1',
      getLocalSlot: () => 0,
      sendTrainingConsent: () => true,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : String(input);
        uploads.push(url);
        if (url.includes('/uploads/token')) {
          return new Response(
            JSON.stringify({
              token: 'utok',
              objectKey: 'shared/ROOM99-1/x.krec.gz',
              retentionDays: 7,
              expiresAtSec: 9_999_999_999,
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 200 });
      },
    });
    cleanups.push(() => obs.dispose());

    // Attempt 1 starts with slot 1 declined, then slot 1 leaves mid-match
    obs.syncRoomView(
      makeRoomView({
        attemptId: 1,
        state: 'playing',
        seats: makeRoomView().seats.map((s) => (s.slot === 1 ? { ...s, trainingConsent: 'declined' } : s)),
      }),
    );
    obs.onLocalInput(1, 0, 1, [{ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }]);
    obs.syncRoomView(
      makeRoomView({
        attemptId: 1,
        state: 'playing',
        seats: makeRoomView().seats.map((s) =>
          s.slot === 1 ? { ...s, pid: null, name: null, connected: false, trainingConsent: 'unknown' } : s,
        ),
      }),
    );
    assert.equal(obs.krec.getAttemptState().allPlayersConsented, false);

    // Transition to lobby must NOT re-enable exportSharedReplay / #toolbar-export-krec for unconsented attempt 1
    obs.syncRoomView(
      makeRoomView({
        attemptId: 1,
        state: 'lobby',
        seats: makeRoomView().seats.map((s) =>
          s.slot === 1 ? { ...s, pid: null, name: null, connected: false, trainingConsent: 'unknown' } : s,
        ),
      }),
    );
    assert.equal(obs.krec.getAttemptState().allPlayersConsented, false);
    assert.equal(toolbarBtn.hidden, true);
    const res = await obs.krec.exportSharedReplay();
    assert.equal(res.uploaded, false);
    assert.equal(
      uploads.some((u) => u.includes('/uploads/')),
      false,
    );
  });

  it('aborts exportSharedReplay on mid-flight warm boot (resync / restored snapshot)', async () => {
    const manifestDeferred = deferResponse();
    const uploads: string[] = [];
    const obs = mountPlayObservability({
      roomId: 'ROOM99',
      getReconnectToken: () => 'recon-tok-1',
      getLocalSlot: () => 0,
      sendTrainingConsent: () => true,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : String(input);
        uploads.push(url);
        if (url === '/core/core-manifest.json') {
          return await manifestDeferred.promise;
        }
        if (url.includes('/uploads/token')) {
          return new Response(
            JSON.stringify({
              token: 'utok',
              objectKey: 'shared/ROOM99-1/x.krec.gz',
              retentionDays: 7,
              expiresAtSec: 9_999_999_999,
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 200 });
      },
    });
    cleanups.push(() => obs.dispose());

    // Start cold-boot consented attempt 1 and begin manual shared export while manifest fetch is pending
    obs.syncRoomView(makeRoomView({ attemptId: 1, state: 'playing' }));
    obs.onLocalInput(1, 0, 1, [{ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }]);
    const exportPromise = obs.krec.exportSharedReplay();

    // Resync completes mid-flight -> match becomes warm boot, so exportSharedReplay must abort
    obs.onResyncCompleted(1);
    assert.equal(obs.krec.getAttemptState().coldBoot, false);
    manifestDeferred.resolve(new Response(JSON.stringify({ coreBuildId: CORE_BUILD_ID }), { status: 200 }));
    const expRes = await exportPromise;
    assert.equal(expRes.uploaded, false);
    assert.equal(
      uploads.some((u) => u.includes('/uploads/')),
      false,
    );
  });

  it('ignores stale playing RoomView for same attempt after onEndMatch without wiping recorder or warm-boot state', () => {
    const obs = mountPlayObservability({
      roomId: 'ROOM99',
      launchCoreBuildId: CORE_BUILD_ID,
      getReconnectToken: () => 'recon-tok-1',
      getLocalSlot: () => 0,
      sendTrainingConsent: () => true,
      fetchImpl: async () => new Response('{}', { status: 200 }),
    });
    cleanups.push(() => obs.dispose());

    obs.syncRoomView(makeRoomView({ attemptId: 1, state: 'playing' }));
    obs.onLocalInput(1, 0, 1, [{ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }]);
    obs.onResyncCompleted(1);
    assert.equal(obs.krec.getAttemptState().coldBoot, false);
    assert.equal(obs.krec.getRecorder()?.getRecordCount(), 1);

    // Host ends match; a stale playing RoomView for the same attemptId=1 must NOT restart or wipe warm-boot state
    obs.onEndMatch();
    obs.syncRoomView(makeRoomView({ attemptId: 1, state: 'playing' }));
    assert.equal(obs.krec.getAttemptState().coldBoot, false);
    assert.equal(obs.krec.getRecorder()?.getRecordCount(), 1);
  });

  it('MatchHistoryBinder renderMatches does not invert MatchKrecStore LRU eviction order', async () => {
    const { doc } = makeFakeHistoryDoc();
    const store = createMatchKrecStore({ maxMatches: 3, maxBytes: 1024 * 1024 });
    const mkEntry = (attemptId: number) => ({
      attemptId,
      matchId: `ROOM99-${attemptId}`,
      mode: 'rollback' as const,
      romSha256: ROM_SHA,
      gameName: 'Smash 64',
      coldBoot: true,
      truncated: false,
      allPlayersConsented: true,
      anyContributorWithdrawn: false,
      gzBytes: gzipSync(new Uint8Array([0x4b, 0x52, 0x43, 0x31])),
      createdAtMs: attemptId * 1000,
    });
    store.put(mkEntry(1));
    store.put(mkEntry(2));
    store.put(mkEntry(3));

    const summary = (attemptId: number): RoomMatchSummary => ({
      attemptId,
      matchId: `ROOM99-${attemptId}`,
      mode: 'rollback',
      delay: 2,
      gameId: 'ssb64',
      gameTitle: 'Smash 64',
      romSha256: ROM_SHA,
      romName: 'ssb64.z64',
      players: [{ slot: 0, name: 'Host' }],
      startedAtMs: attemptId * 1000,
      endedAtMs: attemptId * 1000 + 2000,
      status: 'ended',
      winnerSlot: null,
      finalFrame: null,
      krecAvailable: true,
    });

    const binder = mountMatchHistoryBinder({
      doc,
      roomId: 'ROOM99',
      fetchImpl: async () =>
        new Response(JSON.stringify({ roomId: 'ROOM99', matches: [summary(3), summary(2), summary(1)] }), {
          status: 200,
        }),
      matchKrecStore: store,
      getAuthToken: () => 'tok-1',
    });
    cleanups.push(() => binder.dispose());

    await binder.refresh();
    store.put(mkEntry(4));
    // Oldest entry (1) must be evicted, NOT newest (3)
    assert.deepEqual([store.has(1), store.has(2), store.has(3), store.has(4)], [false, true, true, true]);
  });

  it('MatchHistoryBinder attaches Authorization Bearer header to GET /matches when token is present and omits it when null or empty', async () => {
    const { doc } = makeFakeHistoryDoc();
    const store = createMatchKrecStore();
    const captured: Array<{ url: string; auth: string | null }> = [];
    let currentToken: string | null = 'member-tok-123';

    const binder = mountMatchHistoryBinder({
      doc,
      roomId: 'ROOM99',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const headers = new Headers(init?.headers);
        captured.push({ url, auth: headers.get('authorization') });
        return new Response(JSON.stringify({ roomId: 'ROOM99', matches: [] }), { status: 200 });
      },
      matchKrecStore: store,
      getAuthToken: () => currentToken,
    });
    cleanups.push(() => binder.dispose());

    await binder.refresh();
    currentToken = null;
    await binder.refresh();
    currentToken = '';
    await binder.refresh();

    assert.deepEqual(captured, [
      { url: '/api/v2/rooms/ROOM99/matches', auth: 'Bearer member-tok-123' },
      { url: '/api/v2/rooms/ROOM99/matches', auth: null },
      { url: '/api/v2/rooms/ROOM99/matches', auth: null },
    ]);
  });
});
