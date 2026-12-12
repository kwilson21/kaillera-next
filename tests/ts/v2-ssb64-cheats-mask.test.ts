import assert from 'node:assert/strict';
import test from 'node:test';
import { RoomViewSchema, type RoomView } from '../../shared/protocol/room-schemas.ts';
import { KNOWN_ROMS, SSB64_ONLINE_CHEATS, VANILLA_SSB64_SHA256 } from '../../shared/roms/known-roms.ts';
import { createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { createInputSab } from '../../web/input/input-sab.ts';
import type { CoreBootParams } from '../../web/play/core-host.ts';
import { EngineSession, type EngineHostPort } from '../../web/play/engine-session.ts';
import {
  applySsb64OnlineCheatsToModule,
  computeActiveSlotMask,
  type WasmCoreModule,
} from '../../web/workers/core-bindings.ts';

function makeMod(failMalloc = 0, failSet = 0) {
  const [heap, dec, allocs] = [new Uint8Array(4096), new TextDecoder(), new Set<number>()];
  const sets: string[] = [];
  let [ptr, mc, rc] = [64, 0, 0];
  const mod: WasmCoreModule = Object.assign(Object.create(null), {
    HEAPU8: heap,
    _malloc: (sz: number): number => (++mc === failMalloc ? 0 : (allocs.add(ptr), (ptr += sz + 8) - sz - 8)),
    _free: (p: number): void => void allocs.delete(p),
    _kn_host_cheat_reset: (): number => ((rc += 1), 0),
    _kn_host_cheat_set: (idx: number, en: number, p: number): number => {
      let e = p;
      while (e < heap.length && heap[e] !== 0) e += 1;
      sets.push(`${idx}:${en}:${dec.decode(heap.subarray(p, e))}`);
      return sets.length === failSet ? -1 : 0;
    },
  });
  return { mod, resets: (): number => rc, sets, allocs };
}

const mkView = (sealed: readonly (number | null)[]): RoomView => {
  const seats = [0, 1, 2, 3].map(
    (s) =>
      `{"slot":${s},"pid":${s < 3 ? `"p${s}"` : 'null'},"name":${s < 3 ? `"p${s}"` : 'null'},"seatGeneration":0,"connected":${s < 3},"disconnectedAtMs":null,"sfuOnlyPreferred":false,"romReady":${s < 3},"sealedAtFrame":${sealed[s] ?? null}}`,
  );
  return RoomViewSchema.parse(
    JSON.parse(
      `{"roomId":"RM1","roomVersion":1,"engineVersion":"v2","mode":"rollback","listed":false,"hasPassword":false,"captureAllowed":false,"roomOwnerId":"p0","matchHostSlot":0,"attemptId":1,"delay":2,"gameId":"ssb64","romSha256":"${VANILLA_SSB64_SHA256}","sessionSaveHash":null,"attemptSlots":[0,1,2],"spectatorCount":0,"state":"playing","seats":[${seats.join(',')}]}`,
    ),
  );
};

test('computeActiveSlotMask, SSB64 cheats, and EngineSession syncSealedSeats mask wiring', async () => {
  assert.deepEqual([[], [0], [0, 1], [0, 2, 3], [1, 1, -1, 4, 1.5]].map(computeActiveSlotMask), [0, 1, 3, 13, 2]);
  assert.equal(VANILLA_SSB64_SHA256, '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d');
  assert.equal(SSB64_ONLINE_CHEATS.length, 7);
  assert.equal(KNOWN_ROMS[0]?.sha256, VANILLA_SSB64_SHA256);
  const van = makeMod();
  assert.equal('stringToUTF8' in van.mod, false);
  assert.equal(applySsb64OnlineCheatsToModule(van.mod, VANILLA_SSB64_SHA256.toUpperCase()), true);
  assert.equal(van.resets(), 1);
  assert.deepEqual(
    van.sets,
    SSB64_ONLINE_CHEATS.map((c, i) => `${i}:1:${c.code}`),
  );
  for (const sha of ['73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130', null]) {
    const f = makeMod();
    assert.equal(applySsb64OnlineCheatsToModule(f.mod, sha), false);
    assert.equal(f.resets(), 1);
    assert.equal(f.sets.length, 0);
  }
  const [oom, err] = [makeMod(3, 0), makeMod(0, 4)];
  assert.equal(applySsb64OnlineCheatsToModule(oom.mod, VANILLA_SSB64_SHA256), false);
  assert.equal(applySsb64OnlineCheatsToModule(err.mod, VANILLA_SSB64_SHA256), false);
  assert.equal(van.allocs.size + oom.allocs.size + err.allocs.size, 0);
  const ev: string[] = [];
  const noop = (): void => {};
  const host: EngineHostPort = {
    boot: async (p: CoreBootParams) => void ev.push(`boot:${p.activeSlotMask}:${p.romSha256}`),
    stop: async () => void ev.push('stop'),
    postRemoteInput: noop,
    postRemoteAck: noop,
    postSealSlot: (s: number, f: number) => void ev.push(`seal:${s}:${f}`),
  };
  const SHA = VANILLA_SSB64_SHA256;
  const s = new EngineSession({
    host,
    inputSab: createInputSab(),
    audioSab: createAudioRingSab(1024),
    soloRequested: false,
    getLocalSlot: () => 0,
    ensureAudioStarted: () => Promise.resolve(48000),
    onSpectating: noop,
    onTornDown: noop,
    onBootFailed: (m) => assert.fail(m),
  });
  s.applyRoomView(mkView([null, null, null, null]));
  await s.setRom({ name: 'S', sha256: SHA, bytes: new Uint8Array([0x80]), sizeBytes: 1, savedAtMs: 0 });
  assert.equal(s.getBootInfo()?.activeSlotMask, 7);
  for (const sealed of [
    [null, 120, null, null],
    [null, 120, null, null],
    [null, 120, 240, null],
  ])
    s.applyRoomView(mkView(sealed));
  assert.deepEqual(ev, [`boot:7:${SHA}`, 'seal:1:120', 'seal:2:240']);
  assert.equal(s.getBootInfo()?.activeSlotMask, 7);
  s.dispose();
});
