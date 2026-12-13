import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import * as Ops from '../../worker/src/domain/room-lobby-ops.ts';
import * as Rs from '../../worker/src/domain/room-state.ts';

let [tmp, seq] = [mkdtempSync(join(tmpdir(), 'kn-owner-settings-')), 0];
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const bo = { bundle: true, format: 'esm' as const, platform: 'node' as const, logLevel: 'silent' as const };
async function mut<T>(rel: string, find: RegExp | string, rep: string): Promise<T> {
  const abs = fileURLToPath(new URL(`../../${rel}`, import.meta.url));
  const orig = readFileSync(abs, 'utf8');
  const contents = orig.replace(find, rep);
  assert.notEqual(contents, orig, `no-op: ${rel}`);
  const outfile = join(tmp, `${++seq}.mjs`);
  await build({ ...bo, stdin: { contents, resolveDir: dirname(abs), loader: 'ts' }, outfile });
  return import(pathToFileURL(outfile).href);
}
const b = { roomId: 'M1', mode: 'rollback' as const, listed: true, hasPassword: false, captureAllowed: false };
const seed = (r: Rs.RoomDomain) => (['p1', 'p2'].forEach((p) => r.joinPlayer(p, p, p, false, 1000)), r);

test('K4 room owner settings mutants fail RED: #734 owner restore and owner/password clamping', async () => {
  const check734 = (mod: typeof Rs) => {
    const r = seed(new mod.RoomDomain({ ...b, nowMs: 1000 }));
    r.handleSocketClose(1, 1, 'p2', 1100, false);
    r.handleSocketClose(0, 1, 'p1', 1200, true);
    return (r.joinPlayer('p2', 'p2', 'c2b', false, 1300), r.roomOwnerId === 'p2');
  };
  const rsPath = 'worker/src/domain/room-state.ts';
  assert.ok(check734(Rs) && !check734(await mut(rsPath, /if \(this\.roomOwnerId === null\)[^;]+;/, '')));
  const checkSet = (mod: typeof Ops) => {
    const r = seed(new Rs.RoomDomain({ ...b, listed: false, hasPassword: true, nowMs: 1000 }));
    const bad = mod.updateRoomSettings(r, 'p2', { romSharing: true }, 1100);
    mod.updateRoomSettings(r, 'p1', { listed: true, captureAllowed: true }, 1200);
    return !bad.ok && !r.listed && !r.captureAllowed;
  };
  const ops = 'worker/src/domain/room-lobby-ops.ts';
  const m1 = await mut<typeof Ops>(ops, 'room.roomOwnerId !== requesterPid', 'false');
  const m2 = await mut<typeof Ops>(ops, 'if (room.hasPassword)', 'if (false && room.hasPassword)');
  assert.ok(checkSet(Ops) && !checkSet(m1) && !checkSet(m2));
});
