import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { isZodJitless } from '../../shared/zod-jitless.ts';
import { z } from 'zod';
import { RoomViewSchema } from '../../shared/protocol/room-schemas.ts';

const REPO_ROOT = new URL('../../', import.meta.url);
const readRepo = (rel: string): string => readFileSync(new URL(rel, REPO_ROOT), 'utf8');

test('shared/zod-jitless.ts is the very first import of worker and play entrypoints', () => {
  assert.equal(existsSync(new URL('web/play/zod-jitless.ts', REPO_ROOT)), false, 'web/play/zod-jitless.ts removed');

  for (const entrypoint of ['worker/src/index.ts', 'web/play/index.ts']) {
    const src = readRepo(entrypoint);
    const lines = src.split('\n');
    const firstImportIndex = lines.findIndex((line) => /^\s*import\s+/.test(line));
    assert.equal(firstImportIndex, 0, `${entrypoint}: line 1 must be the shared/zod-jitless import`);
    assert.match(
      lines[0] ?? '',
      /^import\s+['"]\.\.\/\.\.\/shared\/zod-jitless\.ts['"];?$/,
      `${entrypoint}: line 1 must import ../../shared/zod-jitless.ts before any schema-defining module`,
    );
  }
});

test('web/play/index.ts uses static imports except lazy SFU provider adapters', () => {
  const src = readRepo('web/play/index.ts');
  for (const mod of ['room-ws-client.ts', 'match-save-v2.ts', 'session-controller.ts', 'sfu-credentials.ts']) {
    assert.equal(
      new RegExp(`import\\(['"][^'"]*${mod}['"]\\)`).test(src),
      false,
      `${mod} must be a static import now that shared/zod-jitless runs on line 1`,
    );
  }
  assert.match(src, /import\(['"]\.\.\/transport\/livekit-adapter\.ts['"]\)/);
  assert.match(src, /import\(['"]\.\.\/transport\/cf-realtime-adapter\.ts['"]\)/);
});

test('shared/zod-jitless sets jitless mode across shared schemas', () => {
  assert.equal(isZodJitless(), true);
  assert.equal(z.config().jitless, true);
  const parsed = RoomViewSchema.safeParse({
    roomId: 'ROOM01',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: 0,
    delay: 2,
    gameId: 'ssb64',
    romSha256: null,
    sessionSaveHash: null,
    seats: [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: null,
      name: null,
      seatGeneration: 0,
      connected: false,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: false,
      sealedAtFrame: null,
    })),
    spectatorCount: 0,
    state: 'lobby',
  });
  assert.equal(parsed.success, true);
});
