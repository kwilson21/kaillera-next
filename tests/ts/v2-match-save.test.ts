import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { ConfirmedHashes, CoreSnapshot, SimulationCore } from '../../web/netcode/rollback-types.ts';
import { decodeCompressedKrec, encodeCompressedKrec, KrecRecorder, verifyKrecReplay } from '../../web/play/krec-v2.ts';
import { MATCH_SAVE_TTL_MS, MatchSaveStore, MemoryMatchSaveBackend } from '../../web/play/match-save-v2.ts';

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
