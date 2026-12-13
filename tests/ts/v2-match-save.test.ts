import assert from 'node:assert/strict';
import { describe, it, afterEach } from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { ConfirmedHashes, CoreSnapshot, SimulationCore } from '../../web/netcode/rollback-types.ts';
import { decodeCompressedKrec, encodeCompressedKrec, KrecRecorder, verifyKrecReplay } from '../../web/play/krec-v2.ts';
import type { LiveEmulatorHandle } from '../../web/play/live-emulator.ts';
import { IndexedDbMatchSaveBackend, MATCH_SAVE_TTL_MS } from '../../web/play/match-save-v2.ts';
import { MatchSaveStore, MemoryMatchSaveBackend } from '../../web/play/match-save-v2.ts';
import type { MatchSaveMeta, StoredMatchSave } from '../../web/play/match-save-v2.ts';
import { mountPlayMatchSaveRuntime } from '../../web/play/play-match-save-runtime.ts';
import { PlayUiViewModel, type PlayUiState } from '../../web/play/play-ui.ts';
import type { PlaySessionController } from '../../web/play/session-controller.ts';

const SHA_ROM_A = '1'.repeat(64);
const SHA_ROM_B = '2'.repeat(64);
const SHA_CORE_A = 'a'.repeat(64);
const SHA_CORE_B = 'b'.repeat(64);

class ToyReplayCore implements SimulationCore {
  readonly coreBuildId = SHA_CORE_A;
  private frame = 0;
  private state = 0x13572468;

  getFrame(): number {
    return this.frame;
  }

  stepFrame(inputsBySlot: ReadonlyMap<number, N64Input>, _headless: boolean): void {
    this.frame += 1;
    for (const [slot, inp] of inputsBySlot.entries()) {
      const word = ((inp.buttons & 0xffff) << 16) | (((inp.lx + 128) & 0xff) << 8) | ((inp.ly + 128) & 0xff);
      this.state = (Math.imul(this.state ^ (word + slot * 41), 0x01000193) + this.frame) >>> 0;
    }
  }

  saveSnapshot(): CoreSnapshot {
    return {
      frame: this.frame,
      bytes: new Uint8Array(4),
      rdramHash: this.state,
      cpuHash: (this.state ^ this.frame) >>> 0,
    };
  }

  loadSnapshot(_bytes: Uint8Array, frame: number): void {
    this.frame = frame;
  }

  getConfirmedHashes(): ConfirmedHashes {
    return { rdramHash: this.state, cpuHash: (this.state ^ this.frame) >>> 0 };
  }
}

describe('MatchSaveStore (2-minute TTL, exact ROM/core SHA-256, tamper seal & privacy purge)', () => {
  it('saves, peeks, loads within 120,000 ms TTL, and expires + purges past TTL', async () => {
    const backend = new MemoryMatchSaveBackend();
    const store = new MatchSaveStore({ backend });
    assert.equal(store.getTtlMs(), 120_000);
    assert.equal(MATCH_SAVE_TTL_MS, 120_000);

    const snapshot = new Uint8Array(2048);
    for (let i = 0; i < snapshot.byteLength; i += 1) {
      snapshot[i] = (i * 19 + 7) & 0xff;
    }

    const t0 = 1_700_000_000_000;
    const savedMeta = await store.save(
      {
        roomId: 'ROOM42',
        matchId: 'match-42',
        attemptId: 3,
        mode: 'rollback',
        delay: 2,
        frame: 640,
        romSha256: SHA_ROM_A,
        coreBuildId: SHA_CORE_A,
        sessionSaveHash: null,
        snapshotBytes: snapshot,
      },
      t0,
    );
    assert.equal(savedMeta.frame, 640);
    assert.equal(savedMeta.byteLength, 2048);

    // Valid at boundary t0 + 120_000 ms
    const loaded = await store.load(
      {
        roomId: 'ROOM42',
        matchId: 'match-42',
        romSha256: SHA_ROM_A,
        coreBuildId: SHA_CORE_A,
      },
      t0 + 119_500,
    );
    assert.ok(loaded);
    assert.equal(loaded.remainingTtlMs, 500);
    assert.deepEqual(loaded.snapshotBytes, snapshot);

    // Expired at t0 + 120_001 ms -> returns null AND purges stored record
    const expired = await store.load(
      {
        roomId: 'ROOM42',
        matchId: 'match-42',
        romSha256: SHA_ROM_A,
        coreBuildId: SHA_CORE_A,
      },
      t0 + 120_001,
    );
    assert.equal(expired, null);
    assert.deepEqual(await backend.listKeys(), []);
  });

  it('rejects ROM SHA-256 mismatch, coreBuildId mismatch, and tampered snapshot bytes', async () => {
    const backend = new MemoryMatchSaveBackend();
    const store = new MatchSaveStore({ backend });
    const t0 = 1_700_000_000_000;

    await store.save(
      {
        roomId: 'ROOM99',
        matchId: 'match-99',
        attemptId: 1,
        mode: 'rollback',
        delay: 3,
        frame: 300,
        romSha256: SHA_ROM_A,
        coreBuildId: SHA_CORE_A,
        sessionSaveHash: null,
        snapshotBytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      },
      t0,
    );

    // Wrong ROM SHA-256 rejected
    const wrongRom = await store.load({ roomId: 'ROOM99', romSha256: SHA_ROM_B, coreBuildId: SHA_CORE_A }, t0 + 5000);
    assert.equal(wrongRom, null);

    // Wrong coreBuildId rejected
    const wrongCore = await store.load({ roomId: 'ROOM99', romSha256: SHA_ROM_A, coreBuildId: SHA_CORE_B }, t0 + 5000);
    assert.equal(wrongCore, null);

    // Tamper stored snapshot byte -> SHA-256 seal mismatch rejects & purges entry
    const raw = await backend.get('ROOM99');
    assert.ok(raw);
    const mutated = new Uint8Array(raw.snapshotBytes);
    mutated[0] = (mutated[0] ?? 0) ^ 0xff;
    await backend.put('ROOM99', { ...raw, snapshotBytes: mutated });

    const tampered = await store.load({ roomId: 'ROOM99', romSha256: SHA_ROM_A, coreBuildId: SHA_CORE_A }, t0 + 5000);
    assert.equal(tampered, null);
    assert.deepEqual(await backend.listKeys(), []);
  });

  it('supports explicit privacy clearAll() and purgeExpired()', async () => {
    const backend = new MemoryMatchSaveBackend();
    const store = new MatchSaveStore({ backend });
    const t0 = 1_700_000_000_000;

    await store.save(
      {
        roomId: 'ROOMA1',
        matchId: 'm1',
        attemptId: 1,
        mode: 'lockstep',
        delay: 2,
        frame: 100,
        romSha256: SHA_ROM_A,
        coreBuildId: SHA_CORE_A,
        sessionSaveHash: null,
        snapshotBytes: new Uint8Array([9, 8, 7]),
      },
      t0,
    );
    await store.save(
      {
        roomId: 'ROOMB2',
        matchId: 'm2',
        attemptId: 1,
        mode: 'rollback',
        delay: 2,
        frame: 200,
        romSha256: SHA_ROM_A,
        coreBuildId: SHA_CORE_A,
        sessionSaveHash: null,
        snapshotBytes: new Uint8Array([4, 5, 6]),
      },
      t0 + 60_000,
    );

    // At t0 + 130_000: ROOMA1 is expired, ROOMB2 is still valid
    const purged = await store.purgeExpired(t0 + 130_000);
    assert.equal(purged, 1);
    assert.deepEqual(await backend.listKeys(), ['ROOMB2']);

    // Privacy clear wipes remaining entries
    await store.clearAll();
    assert.deepEqual(await backend.listKeys(), []);
  });
});

describe('.krec v2 fflate gzip compression round-trip', () => {
  it('compresses and decompresses .krec v2 cleanly and passes deterministic replay verification', () => {
    const coreA = new ToyReplayCore();
    const recorder = new KrecRecorder({
      schemaVersion: 2,
      lifecycle: 'shared',
      matchId: 'match-gzip-1',
      attemptId: 2,
      coreBuildId: SHA_CORE_A,
      romSha256: SHA_ROM_A,
      sessionSaveHash: null,
      delay: 2,
      playerCount: 2,
      coldBoot: true,
      allPlayersConsented: true,
      createdAtIso: '2026-12-03T12:00:00Z',
    });

    for (let f = 0; f < 120; f += 1) {
      const p0: N64Input = { buttons: f % 4 === 0 ? 0x8000 : 0, lx: 0, ly: 0, cx: 0, cy: 0 };
      const p1: N64Input = { buttons: f % 6 === 0 ? 0x4000 : 0, lx: 0, ly: 0, cx: 0, cy: 0 };
      recorder.recordInput(f, 0, p0);
      recorder.recordInput(f, 1, p1);
      coreA.stepFrame(
        new Map([
          [0, p0],
          [1, p1],
        ]),
        true,
      );
      if (coreA.getFrame() % 30 === 0) {
        const h = coreA.getConfirmedHashes();
        recorder.recordCheckpoint(coreA.getFrame(), h.rdramHash, h.cpuHash);
      }
    }

    const rawBytes = recorder.encode();
    const gzBytes = encodeCompressedKrec(recorder);
    assert.equal(gzBytes[0], 0x1f);
    assert.equal(gzBytes[1], 0x8b);
    assert.ok(gzBytes.byteLength < rawBytes.byteLength, 'Expected gzip .krec to be smaller than raw bytes');

    const decoded = decodeCompressedKrec(gzBytes);
    assert.equal(decoded.header.matchId, 'match-gzip-1');
    assert.equal(decoded.records.length, 240);
    assert.equal(decoded.checkpoints.length, 4);

    const report = verifyKrecReplay(decoded, new ToyReplayCore());
    assert.equal(report.ok, true);
    assert.equal(report.framesReplayed, 120);
    assert.equal(report.checkpointsChecked, 4);

    // Reject non-gzip bytes cleanly
    assert.throws(() => decodeCompressedKrec(rawBytes), /Invalid gzip header/);
  });
});

describe('MatchSaveStore.peekRoom & mountPlayMatchSaveRuntime E2E', () => {
  const prevIdb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  afterEach(() =>
    prevIdb ? Object.defineProperty(globalThis, 'indexedDB', prevIdb) : Reflect.deleteProperty(globalThis, 'indexedDB'),
  );
  const installFakeIdb = () => {
    const stores = new Map<string, Map<string, StoredMatchSave>>();
    const noop = () => {};
    const q = <T>(result: T, tx: { oncomplete: () => void }) => {
      const r = { result, onsuccess: noop, onerror: null };
      return (queueMicrotask(() => [r.onsuccess(), tx.oncomplete()]), r);
    };
    const open = () => {
      const transaction = (n: string) => {
        const s = stores.get(n) ?? new Map<string, StoredMatchSave>();
        const t = { oncomplete: noop, objectStore: () => os };
        const os = {
          get: (k: string) => q(s.get(k), t),
          put: (v: StoredMatchSave, k: string) => q((s.set(k, v), k), t),
          delete: (k: string) => q(void s.delete(k), t),
          getAllKeys: () => q([...s.keys()], t),
          clear: () => q(void s.clear(), t),
        };
        return t;
      };
      const [has, mk] = [(n: string) => stores.has(n), (n: string) => void stores.set(n, new Map())];
      const db = { objectStoreNames: { contains: has }, createObjectStore: mk, close: noop, transaction };
      const r = { result: db, onupgradeneeded: noop, onsuccess: noop };
      return (queueMicrotask(() => [!stores.has('matches') && r.onupgradeneeded(), r.onsuccess()]), r);
    };
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: { open } });
  };
  const s0 = { attemptId: 1, mode: 'rollback' as const, delay: 2, romSha256: SHA_ROM_A, coreBuildId: SHA_CORE_A };
  const s1 = { sessionSaveHash: null, snapshotBytes: new Uint8Array([7, 8, 9]) };
  const baseSave = (roomId: string, frame: number) => ({ ...s0, ...s1, roomId, matchId: `${roomId}-1`, frame });

  it('peekRoom returns MatchSaveMeta without URL params and purges expired/tampered records', async () => {
    const backend = new MemoryMatchSaveBackend();
    const [store, t0] = [new MatchSaveStore({ backend }), 1_700_000_000_000];
    await store.save(baseSave('PEEK01', 450), t0);
    const peeked = await store.peekRoom('PEEK01', t0 + 10_000);
    assert.deepEqual([peeked?.frame, peeked?.romSha256], [450, SHA_ROM_A]);
    assert.deepEqual([await store.peekRoom('PEEK01', t0 + 120_001), await backend.listKeys()], [null, []]);
    await store.save(baseSave('PEEK02', 90), t0);
    const raw = (await backend.get('PEEK02'))!;
    await backend.put('PEEK02', { ...raw, snapshotBytes: new Uint8Array([9, 8, 9]) });
    assert.deepEqual([await store.peekRoom('PEEK02', t0 + 1000), await backend.listKeys()], [null, []]);
    await backend.put('PEEK03', raw);
    assert.deepEqual([await store.peekRoom('PEEK03', t0 + 1000), await backend.get('PEEK03')], [null, null]);
  });

  it('mountPlayMatchSaveRuntime handles manifest fetch/fallback, peek banners, host-only 900f checkpoints, pagehide & resume', async () => {
    installFakeIdb();
    const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
    const seat = (i: number) =>
      `{"slot":${i},"pid":"p${i}","name":"P${i}","seatGeneration":1,"connected":true,"disconnectedAtMs":null,"sfuOnlyPreferred":false,"romReady":true,"sealedAtFrame":null}`;
    // SAFETY: static RoomView fixture matching schema for match-save runtime E2E.
    const mkView = (st: RoomView['state'], aid: number): RoomView =>
      JSON.parse(
        `{"roomId":"E2E1","roomVersion":1,"engineVersion":"v2","mode":"rollback","listed":false,"hasPassword":false,"captureAllowed":false,"roomOwnerId":"p0","matchHostSlot":0,"attemptId":${aid},"delay":2,"gameId":"smash64","romSha256":"${SHA_ROM_A}","sessionSaveHash":null,"seats":[${seat(0)},${seat(1)}],"spectatorCount":0,"state":"${st}"}`,
      ) as RoomView;
    const idbStore = new MatchSaveStore({ backend: new IndexedDbMatchSaveBackend() });
    await idbStore.save(baseSave('E2E1', 320));
    let prompt: MatchSaveMeta | null = null;
    let slot: number | null = 0;
    let rom: string | null = SHA_ROM_A;
    let [status, pid, view, exports, flushed, fetches] = ['', 'p0', mkView('lobby', 1), 0, 0, 0];
    let exportGate: Promise<void> | null = null;
    let fetchGate: Promise<void> | null = null;
    const [restored, onRestored]: [Array<{ frame: number; len: number }>, number[]] = [[], []];
    const snap = async () => (await exportGate, { frame: 900 * ++exports, snapshotBytes: new Uint8Array([1, 2, 3]) });
    // SAFETY: partial LiveEmulatorHandle test double supplying match-save methods.
    const emu = {
      getRomSha256: () => rom,
      exportCheckpointSnapshot: snap,
      restoreMatchSnapshot: async (f: number, b: Uint8Array) => (restored.push({ frame: f, len: b.byteLength }), true),
    } satisfies Partial<LiveEmulatorHandle> as LiveEmulatorHandle;
    let uiVm: PlayUiViewModel | null = null;
    const vm = {
      setStatusMessage: (m: string) => void [(status = m), uiVm?.setStatusMessage(m)],
      setSavedMatchPrompt: (m: MatchSaveMeta | null) => void (prompt = m),
      // SAFETY: partial PlayUiState double exposing savedMatchPrompt for runtime checks.
      getState: () => ({ savedMatchPrompt: prompt }) satisfies Partial<PlayUiState> as PlayUiState,
    };
    const mkRt = (roomId: string, solo: boolean, coreBuildId: string | null, status: number, core?: string) => {
      const res = () => new Response(core ? JSON.stringify({ coreBuildId: core }) : '', { status });
      const f = async () => (await fetchGate, ++fetches, res());
      const controller = { getLocalSlot: () => (solo ? 0 : slot), getLatestView: () => (solo ? null : view) };
      const o = { launch: { roomId, romSha256: solo ? SHA_ROM_A : null, coreBuildId }, soloRequested: solo };
      const p = { initialHostAllowed: true, fetchImpl: f, getLocalPid: () => pid, controller };
      const g = {
        getLiveEmulator: () => emu,
        flushAudio: () => void (flushed += 1),
        getViewModel: () => (solo ? null : vm),
      };
      const onRestoredSnapshot = (r: { meta: MatchSaveMeta }) => void onRestored.push(r.meta.frame);
      return mountPlayMatchSaveRuntime({ ...o, ...p, ...g, onRestoredSnapshot });
    };
    const emptyRt = mkRt('EMPTY', false, null, 404);
    await emptyRt.peekOnMount();
    assert.equal(fetches, 0);
    emptyRt.dispose();
    const getPrompt = (): MatchSaveMeta | null => prompt;
    const rt = mkRt('E2E1', false, SHA_CORE_B, 200, SHA_CORE_A);
    await rt.peekOnMount();
    assert.equal(getPrompt()?.frame, 320);
    const lr = (sha256: string) =>
      [rt.onRomLoaded({ sha256, name: 'r.z64', sizeBytes: 4, savedAtMs: 0, bytes: new Uint8Array(4) }), tick(40)][1];
    assert.deepEqual([(await lr(SHA_ROM_B), getPrompt()), (await lr(SHA_ROM_A), getPrompt()?.frame)], [null, 320]);
    // P1-4: PlayUiViewModel.acceptSavedMatch preserves synchronous ROM-mismatch status.
    const [z0, zn, zp] = [() => 0, () => null, () => 'lobby' as const];
    const cStub = { getPhase: zp, getLocalSlot: z0, getActiveDesyncNotice: zn, getManualResyncRequestsSent: z0 };
    // SAFETY: minimal PlaySessionController double for acceptSavedMatch status check.
    const cP = cStub satisfies Partial<PlaySessionController> as PlaySessionController;
    uiVm = new PlayUiViewModel({ controller: cP, onResumeSavedMatch: (m) => void rt.onResumeSavedMatch(m) });
    void [uiVm.setSavedMatchPrompt(getPrompt()!), (rom = SHA_ROM_B), uiVm.acceptSavedMatch()];
    await tick();
    assert.deepEqual([/does not match/.test(uiVm.getState().statusMessage), restored.length], [true, 0]);
    rom = SHA_ROM_A;
    await rt.onResumeSavedMatch(getPrompt()!);
    assert.deepEqual([flushed, onRestored, restored], [1, [320], [{ frame: 320, len: 3 }]]);
    // Non-host cannot peek, resume, checkpoint, or flush on pagehide; syncRoomView clears prompt.
    [pid, slot] = ['p1', 1];
    const saved320 = (await idbStore.peekRoom('E2E1'))!;
    prompt = saved320;
    rt.syncRoomView((view = mkView('playing', 2)));
    assert.equal(getPrompt(), null);
    await [rt.peekOnMount(), lr(SHA_ROM_A), rt.onResumeSavedMatch(saved320)][2];
    assert.equal(getPrompt(), null);
    [rt.onStats(900), ([pid, slot] = ['spec', null]), rt.onStats(900)];
    await idbStore.deleteRoom('E2E1').then(() => rt.flushOnPageHide());
    await tick();
    assert.deepEqual([exports, restored.length, await idbStore.peekRoom('E2E1')], [0, 1, null]);

    [pid, slot] = ['p0', 0];
    rt.onStats(899);
    await [rt.onStats(900), tick()][1];
    const cp = await rt.store.peekRoom('E2E1');
    assert.deepEqual([exports, cp?.frame, cp?.coreBuildId], [1, 900, SHA_CORE_A]);
    await rt.store.deleteRoom('E2E1').then(() => rt.flushOnPageHide());
    await tick();
    assert.equal((await rt.store.peekRoom('E2E1'))?.frame, 900);
    // onRomLoaded clears lastSnapshot (pagehide no-op) and discards in-flight pre-switch export.
    let doneGate = () => {};
    exportGate = new Promise<void>((r) => (doneGate = r));
    rt.onStats(1800);
    await rt.store.deleteRoom('E2E1').then(() => lr(SHA_ROM_B));
    void [rt.flushOnPageHide(), doneGate(), (exportGate = null)];
    await tick();
    assert.equal(await rt.store.peekRoom('E2E1'), null);
    await [rt.syncRoomView(mkView('lobby', 2)), tick()][1];
    assert.equal(await rt.store.peekRoom('E2E1'), null);
    rt.dispose();

    // P1-2: 404 manifest + null launch.coreBuildId refuses restore; mismatched build reports incompatible core.
    const saved = await idbStore.save(baseSave('E2E3', 150));
    const [noBuild, badBuild] = [mkRt('E2E3', false, null, 404), mkRt('E2E3', false, SHA_CORE_B, 404)];
    await noBuild.onResumeSavedMatch(saved);
    assert.match(status, /Unable to verify core build/);
    await badBuild.onResumeSavedMatch(saved);
    assert.match(status, /incompatible core/);
    [noBuild.dispose(), badBuild.dispose()];

    const fbRt = mkRt('E2E2', true, SHA_CORE_B, 404);
    await [fbRt.onStats(900), tick()][1];
    assert.equal((await fbRt.store.peekRoom('E2E2'))?.coreBuildId, SHA_CORE_B);
    await [fbRt.clearSavedMatch(true), tick()][1];
    assert.equal(await fbRt.store.peekRoom('E2E2'), null);
    fbRt.dispose();

    let doneFetch = () => {};
    fetchGate = new Promise<void>((r) => (doneFetch = r));
    const raceRt = mkRt('E2E4', true, SHA_CORE_B, 200, SHA_CORE_A);
    const saving = raceRt.saveMatchCheckpoint(44, new Uint8Array([1, 2]));
    void [raceRt.clearSavedMatch(true), doneFetch(), (fetchGate = null)];
    const rOut = [await saving, raceRt.getLastSnapshotFrame(), await raceRt.store.peekRoom('E2E4')];
    assert.deepEqual(rOut, [false, null, null]);
    raceRt.dispose();
  });
});
