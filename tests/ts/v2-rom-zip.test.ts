import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { RoomViewSchema } from '../../shared/protocol/room-schemas.ts';
import { VANILLA_SSB64_SHA256 } from '../../shared/roms/known-roms.ts';
import { createHostRomRuntime, renderHostRomInfo } from '../../web/play/host-rom-info.ts';
import { bindHostSettingsDom } from '../../web/play/host-settings-binder.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { resolveKnownRom } from '../../web/play/rom-library.ts';
import { bindRomLoader } from '../../web/play/rom-loader.ts';
import { extractRomFromZip, isZipArchive, MAX_EXTRACTED_ROM_BYTES, ZipRomError } from '../../web/play/rom-zip.ts';

class FakeEl extends EventTarget {
  hidden = false;
  disabled = false;
  checked = false;
  value = '';
  textContent = '';
  className = '';
  classList = { remove: () => {}, toggle: () => false };
}
const byId = new Map<string, FakeEl>(Object.values(PLAY_IDS).map((id) => [id, new FakeEl()]));
// SAFETY: test double Document supplies getElementById for ROM/host-settings elements.
const doc = Object.assign(Object.create(null), { getElementById: (id: string) => byId.get(id) ?? null }) as Document;
const s = (i: number) =>
  `{"slot":${i},"pid":${i < 2 ? `"p${i}"` : 'null'},"name":null,"seatGeneration":1,"connected":${i < 2},"disconnectedAtMs":null,"sfuOnlyPreferred":false,"romReady":false,"sealedAtFrame":null}`;
const parseView = (v: number, sha: string) => {
  const j = `{"roomId":"RM01","roomVersion":${v},"engineVersion":"v2","mode":"rollback","listed":true,"hasPassword":false,"captureAllowed":false,"roomOwnerId":"p0","matchHostSlot":0,"attemptId":0,"delay":2,"gameId":null,"romSha256":"${sha}","romName":null,"romSize":null,"romSharing":false,"sessionSaveHash":null,"spectatorCount":0,"state":"lobby","seats":[${[0, 1, 2, 3].map(s).join(',')}]}`;
  return RoomViewSchema.parse(JSON.parse(j));
};

test('PR 2B ROM zip, KNOWN_ROMS, #host-rom-info, rom-ready A->B->A, and streaming lock', async (t) => {
  const sha = VANILLA_SSB64_SHA256;
  const ok = resolveKnownRom(sha);
  assert.equal(ok.verified && ok.gameName, 'Super Smash Bros.');
  assert.equal(resolveKnownRom('0'.repeat(64)).verified, false);
  assert.equal(MAX_EXTRACTED_ROM_BYTES, 128 * 1024 * 1024);

  const rom = new Uint8Array([0x80, 0x37, 0x12, 0x40, 1, 2, 3, 4]);
  const z = zipSync({ '__MACOSX/._S.z64': rom, 'a/._h.z64': rom, 'a/e.z64': new Uint8Array(0), 'a/S.z64': rom });
  assert.deepEqual([isZipArchive('p.ZIP', new Uint8Array(0)), isZipArchive('x.bin', z)], [true, true]);
  assert.deepEqual(extractRomFromZip(z), { name: 'S.z64', bytes: rom });
  assert.deepEqual(extractRomFromZip(zipSync({ 'G.N64': rom }, { level: 0 })), { name: 'G.N64', bytes: rom });
  const [noRom, big] = [zipSync({ 'r.txt': rom }), zipSync({ 'b.z64': new Uint8Array(256) }, { level: 0 })];
  assert.ok(new ZipRomError('corrupt', 'x') instanceof Error);
  assert.throws(() => extractRomFromZip(noRom), { name: 'ZipRomError', code: 'no-rom' });
  assert.throws(() => extractRomFromZip(rom.slice(0, 4)), { name: 'ZipRomError', code: 'corrupt' });
  assert.throws(() => extractRomFromZip(big, 64), { name: 'ZipRomError', code: 'oversized' });
  const [st, sv, em]: [string[], string[], string[]] = [[], [], []];
  const saveRom = async (name: string, b: Uint8Array) => (
    sv.push(name),
    { sha256: sha, name, sizeBytes: b.byteLength, savedAtMs: 1, verified: true, bytes: b }
  );
  const [onStatus, onRom] = [(m: string) => st.push(m), (r: { name: string }) => em.push(r.name)];
  const loader = bindRomLoader({ doc, onStatus, onRom, listCachedRoms: async () => [], saveRomToLibrary: saveRom });
  const drop = (name: string, b: Uint8Array) => {
    const dt = { files: [{ name, arrayBuffer: async () => b.slice().buffer }] };
    byId.get(PLAY_IDS.romDrop)!.dispatchEvent(Object.assign(new Event('drop'), { dataTransfer: dt }));
    return new Promise((r) => setTimeout(r, 20));
  };
  await drop('SSB64.zip', zipSync({ 'd/SSB64.v64': rom }));
  await drop('bad.zip', zipSync({ 'n.txt': new Uint8Array([1]) }));
  assert.deepEqual([sv, em], [['SSB64.v64'], ['SSB64.v64']]);
  assert.match(st.at(-1) ?? '', /No \.z64\/\.n64\/\.v64 ROM found/);
  loader.dispose();
  const infoEl = byId.get(PLAY_IDS.hostRomInfo)!;
  const r = (isHost: boolean, romSha256: string | null, romSize: number | null) =>
    renderHostRomInfo(doc, { isHost, isSpectator: false, romSha256, romName: romSha256 ? 's.z64' : null, romSize });
  r(true, null, null);
  assert.equal(infoEl.hidden, true);
  r(false, null, null);
  assert.equal(infoEl.textContent, 'Waiting for host to load a ROM');
  r(false, VANILLA_SSB64_SHA256, 12 * 1024 * 1024);
  assert.equal(infoEl.textContent, 'Host ROM: Super Smash Bros. | 12 MB');
  const sent: boolean[] = [];
  const sendRomReady = (p: { ready: boolean } | boolean) => (typeof p === 'object' && sent.push(p.ready), true);
  const [getWs, getPid] = [() => ({ sendRomReady }), () => 'p1'];
  const rt = createHostRomRuntime(doc, getWs, getPid);
  const [shaA, shaB] = ['a'.repeat(64), 'b'.repeat(64)];
  rt.noteLocalRom({ sha256: shaA, name: 'A.z64', sizeBytes: 1024 });
  [shaA, shaB, shaA].forEach((sha, idx) => rt.onRoomView(parseView(idx + 1, sha)));
  assert.deepEqual(sent, [true, false, true]);
  t.after(() => ['HTMLInputElement', 'HTMLSelectElement'].forEach((k) => Reflect.deleteProperty(globalThis, k)));
  ['HTMLInputElement', 'HTMLSelectElement'].forEach((k) => Reflect.set(globalThis, k, FakeEl));
  const [opt, disc, mode] = [PLAY_IDS.optRomSharing, PLAY_IDS.romSharingDisclaimer, PLAY_IDS.modeSelect].map((k) =>
    byId.get(k)!,
  );
  opt!.checked = true;
  const binder = bindHostSettingsDom({ doc, storage: null });
  mode!.value = 'streaming';
  mode!.dispatchEvent(new Event('change'));
  assert.deepEqual([opt!.disabled, opt!.checked, disc!.hidden], [true, false, true]);
  binder.dispose();
});
