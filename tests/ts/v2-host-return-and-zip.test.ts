import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { clearRoomReturnTokens, resolveInitialIdentityPlan } from '../../web/play/host-return-runtime.ts';
import { parsePlayLaunchParams } from '../../web/play/launch-params.ts';
import { extractRomFromZip, extractRomFromZipAsync } from '../../web/play/rom-zip.ts';

class MemStorage extends Map<string, string> {
  getItem = (k: string): string | null => this.get(k) ?? null;
  setItem = (k: string, v: string): void => void this.set(k, v);
  removeItem = (k: string): void => void this.delete(k);
}

const makeReconnectToken = (roomId: string, pid: string): string =>
  `${Buffer.from(JSON.stringify({ kind: 'reconnect', roomId, pid, exp: 9999999999 })).toString('base64url')}.Sig_B64-Url`;

function withStorage(fn: (local: MemStorage, session: MemStorage) => void): void {
  const prev = ['localStorage', 'sessionStorage'].map(
    (k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const,
  );
  const [local, session] = [new MemStorage(), new MemStorage()];
  Reflect.set(globalThis, 'localStorage', local);
  Reflect.set(globalThis, 'sessionStorage', session);
  try {
    fn(local, session);
  } finally {
    for (const [k, d] of prev) {
      if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
}

function findCdOffset(zip: Uint8Array): number {
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let i = zip.byteLength - 22; i >= 0; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) return dv.getUint32(i + 16, true);
  }
  throw new Error('EOCD not found');
}

function buildDataDescriptorZip(name: string, payload: Uint8Array): Uint8Array {
  const src = zipSync({ [name]: payload }, { level: 0 });
  const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const dataEnd = 30 + dv.getUint16(26, true) + dv.getUint16(28, true) + payload.byteLength;
  const cdOff = findCdOffset(src);
  const dd = new Uint8Array(16);
  const ddDv = new DataView(dd.buffer);
  [0x08074b50, dv.getUint32(14, true), payload.byteLength, payload.byteLength].forEach((v, i) =>
    ddDv.setUint32(i * 4, v, true),
  );
  const out = new Uint8Array(src.byteLength + 16);
  out.set(src.subarray(0, dataEnd), 0);
  out.set(dd, dataEnd);
  out.set(src.subarray(cdOff), cdOff + 16);
  const outDv = new DataView(out.buffer);
  outDv.setUint16(6, outDv.getUint16(6, true) | 0x08, true);
  [14, 18, 22].forEach((off) => outDv.setUint32(off, 0, true));
  outDv.setUint32(out.byteLength - 6, cdOff + 16, true);
  outDv.setUint16(cdOff + 24, outDv.getUint16(cdOff + 24, true) | 0x08, true);
  return out;
}

test('clearRoomReturnTokens removes localStorage return tokens only when stored pid matches caller', () =>
  withStorage((local, session) => {
    const [hostTok, p1Tok, p2Tok] = ['p-host', 'p1', 'p2'].map((p) => makeReconnectToken('RM1', p));
    local.setItem('kn-host-return:RM1', hostTok!);
    local.setItem('kn-player-return:RM1', p1Tok!);
    local.setItem('kn-player-return:RM1:p1', p1Tok!);
    local.setItem('kn-player-return:RM1:p2', p2Tok!);
    session.setItem('kn-reconnect-token:RM1', p2Tok!);

    clearRoomReturnTokens('RM1', 'p2');
    assert.deepEqual(
      ['kn-player-return:RM1:p2', 'kn-host-return:RM1', 'kn-player-return:RM1', 'kn-player-return:RM1:p1'].map((k) =>
        local.getItem(k),
      ),
      [null, hostTok, p1Tok, p1Tok],
    );
    assert.equal(session.getItem('kn-reconnect-token:RM1'), null);

    clearRoomReturnTokens('RM1', 'p1');
    assert.deepEqual(
      [
        local.getItem('kn-player-return:RM1'),
        local.getItem('kn-player-return:RM1:p1'),
        local.getItem('kn-host-return:RM1'),
      ],
      [null, null, hostTok],
    );
    clearRoomReturnTokens('RM1', 'p-host');
    assert.equal(local.getItem('kn-host-return:RM1'), null);
  }));

test('resolveInitialIdentityPlan assigns fresh spectator pid without reusing or clobbering session tabPid', () =>
  withStorage((_local, session) => {
    session.setItem('kn-player-id', 'p-seated');
    const specSearch = '?room=RM1&spectate=1';
    const specPlan = resolveInitialIdentityPlan(specSearch, parsePlayLaunchParams(specSearch), false);
    assert.ok(specPlan.pid !== 'p-seated' && specPlan.initialToken === null);
    assert.equal(session.getItem('kn-player-id'), 'p-seated');
    const freshPlan = resolveInitialIdentityPlan(
      specSearch,
      { ...parsePlayLaunchParams(specSearch), pid: 'p-seated' },
      false,
    );
    assert.ok(freshPlan.pid !== 'p-seated' && session.getItem('kn-player-id') === 'p-seated');
    const explicit = '?room=RM1&spectate=1&pid=p-explicit';
    assert.equal(resolveInitialIdentityPlan(explicit, parsePlayLaunchParams(explicit), false).pid, 'p-explicit');
    assert.equal(resolveInitialIdentityPlan('?room=RM1', parsePlayLaunchParams('?room=RM1'), false).pid, 'p-seated');
  }));

test('extractRomFromZip verifies IEEE CRC-32 for valid, data-descriptor, and corrupted entries', async () => {
  const rom = new Uint8Array([0x80, 0x37, 0x12, 0x40, 1, 2, 3, 4, 5, 6, 7, 8]);
  const stored = zipSync({ 'smash.z64': rom }, { level: 0 });
  const deflated = zipSync({ 'smash.z64': rom }, { level: 6 });
  for (const zip of [stored, deflated, buildDataDescriptorZip('smash.z64', rom)]) {
    assert.deepEqual(extractRomFromZip(zip), { name: 'smash.z64', bytes: rom });
  }
  const flip = (src: Uint8Array, off: number, mask: number) => {
    const copy = src.slice();
    copy[off] = (copy[off] ?? 0) ^ mask;
    return copy;
  };
  const badPayload = flip(stored, 30 + 'smash.z64'.length + 4, 0x01);
  const badCrc = { name: 'ZipRomError', code: 'corrupt', message: /CRC-32/ };
  assert.throws(() => extractRomFromZip(badPayload), badCrc);
  await assert.rejects(() => extractRomFromZipAsync(badPayload), badCrc);
  assert.throws(() => extractRomFromZip(flip(deflated, 14, 0xff)), badCrc);
  assert.throws(() => extractRomFromZip(flip(deflated, findCdOffset(deflated) + 16, 0xff)), badCrc);
});
