import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import { zipSync } from 'fflate';
import { RoomViewSchema } from '../../shared/protocol/room-schemas.ts';

const bo = { bundle: true, format: 'esm' as const, platform: 'node' as const, logLevel: 'silent' as const };
async function mut<T>(rel: string, find: RegExp, rep: string): Promise<T> {
  const abs = new URL(`../../${rel}`, import.meta.url).pathname;
  const orig = readFileSync(abs, 'utf8');
  const contents = orig.replace(find, rep);
  assert.notEqual(contents, orig, rel);
  const stdin = { contents, resolveDir: abs.replace(/\/[^/]+$/, ''), loader: 'ts' as const };
  const { outputFiles } = await build({ ...bo, external: ['livekit-client'], write: false, stdin });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles![0]!.contents).toString('base64')}`);
}
// SAFETY: minimal stand-in Document for headless K4 mutant verification.
const mkDoc = () => Object.assign(Object.create(null) satisfies object as Document, { getElementById: () => null });
const s = (i: number) =>
  `{"slot":${i},"pid":${i < 2 ? `"p${i}"` : 'null'},"name":null,"seatGeneration":1,"connected":${i < 2},"disconnectedAtMs":null,"sfuOnlyPreferred":false,"romReady":${i === 0},"sealedAtFrame":null}`;
const view = RoomViewSchema.parse(
  JSON.parse(
    `{"roomId":"M2B","roomVersion":1,"engineVersion":"v2","mode":"rollback","listed":true,"hasPassword":false,"captureAllowed":false,"roomOwnerId":"p0","matchHostSlot":0,"attemptId":0,"delay":2,"gameId":null,"romSha256":"${'a'.repeat(64)}","romName":"A.z64","romSize":4,"romSharing":true,"sessionSaveHash":null,"spectatorCount":0,"state":"lobby","seats":[${[0, 1, 2, 3].map(s).join(',')}]}`,
  ),
);

test('K4 invite & ROM sharing mutants fail RED: invite /join route, streaming romSharing, peer romReady, and zip-bomb cap', async () => {
  const ci = await import('../../web/play/invite-url.ts');
  const mi = await mut<typeof ci>('web/play/invite-url.ts', /new URL\('\/join'/, "new URL('/play/play-v2.html'");
  assert.ok(ci.buildInviteUrl({ origin: 'https://t.test', roomCode: 'RM1' }).includes('/join?room=RM1'));
  assert.equal(mi.buildInviteUrl({ origin: 'https://t.test', roomCode: 'RM1' }).includes('/join?room=RM1'), false);

  const cs = await import('../../web/play/shell-binder.ts');
  const ms = await mut<typeof cs>('web/play/shell-binder.ts', /s\.romReady \|\|/, 'true ||');
  const ms2 = await mut<typeof cs>('web/play/shell-binder.ts', /&& view\.mode !== 'streaming'/, '');
  const runSb = (mod: typeof cs, mode: 'rollback' | 'streaming') => {
    const sb = mod.createShellBinder({ doc: mkDoc(), localPid: 'p0', soloRequested: false, debugUi: false });
    sb.syncFromRoomView({ ...view, mode, romSharing: mode === 'streaming' }, true);
    const st = sb.getState();
    return (sb.dispose(), st);
  };
  assert.ok(runSb(cs, 'rollback').readyCount === 1 && runSb(ms, 'rollback').readyCount !== 1);
  assert.ok(runSb(cs, 'streaming').romSharing === false && runSb(ms2, 'streaming').romSharing !== false);

  const cz = await import('../../web/play/rom-zip.ts');
  const mz = await mut<typeof cz>('web/play/rom-zip.ts', /> maxBytes/g, '> 1e12');
  const large = zipSync({ 'big.z64': new Uint8Array(128) }, { level: 0 });
  assert.throws(() => cz.extractRomFromZip(large, 32));
  assert.doesNotThrow(() => mz.extractRomFromZip(large, 32));
});
