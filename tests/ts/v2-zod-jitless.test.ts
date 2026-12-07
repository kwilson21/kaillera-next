import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { RoomViewSchema } from '../../shared/protocol/room-schemas.ts';
import { isZodJitless, z } from '../../shared/zod-jitless.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const readRepo = (rel: string): string => readFileSync(resolve(REPO_ROOT, rel), 'utf8');

function walkSourceFiles(relDir: string, out: string[]): void {
  const absDir = resolve(REPO_ROOT, relDir);
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const relPath = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (relPath === 'web/static/dist' || relPath === 'web/dist' || relPath === 'web/static/ejs') continue;
      walkSourceFiles(relPath, out);
      continue;
    }
    if (/\.(?:ts|mts|js|mjs)$/.test(entry.name)) {
      out.push(relPath);
    }
  }
}

function collectEsmPostOrder(entryAbs: string, seen = new Set<string>(), order: string[] = []): string[] {
  const norm = resolve(entryAbs);
  if (seen.has(norm)) return order;
  seen.add(norm);
  const src = readFileSync(norm, 'utf8');
  for (const match of src.matchAll(
    /(?:^|[;}\s])import(?:\s*(?:\*|[A-Za-z_${])[^'"]*?from\s*|\s*)['"](\.[^'"]+)['"]/g,
  )) {
    const spec = match[1];
    if (spec) collectEsmPostOrder(resolve(dirname(norm), spec), seen, order);
  }
  order.push(norm);
  return order;
}

function verifySplitBundleNoEvalAndOrder(distDir: string): void {
  const playEntry = resolve(distDir, 'v2-play.js');
  const order = collectEsmPostOrder(playEntry);
  let sawJitless = false;
  for (const chunkPath of order) {
    const src = readFileSync(chunkPath, 'utf8');
    const jitlessIdx = src.indexOf('.config({jitless:!0})');
    if (jitlessIdx !== -1) {
      for (const marker of ['"manual-resync-request"', '"rollback","lockstep","streaming"']) {
        const markerIdx = src.indexOf(marker);
        if (markerIdx !== -1) {
          assert.ok(jitlessIdx < markerIdx, `${chunkPath}: jitless config must precede app schema ${marker}`);
        }
      }
      sawJitless = true;
      continue;
    }
    const firstSchemaIdx = src.search(/\b[A-Za-z_$][\w$]*\.(?:object|enum|tuple|discriminatedUnion)\(/);
    if (firstSchemaIdx !== -1) {
      assert.ok(sawJitless, `${chunkPath}: schema chunk evaluated before any jitless config`);
    }
  }
  assert.equal(sawJitless, true, 'built v2-play bundle must evaluate jitless config');

  const urls = ['v2-play.js', 'v2-lobby.js', 'v2-demo-lab.js'].map(
    (name) => pathToFileURL(resolve(distDir, name)).href,
  );
  const zodJitlessUrl = pathToFileURL(resolve(REPO_ROOT, 'shared/zod-jitless.ts')).href;
  const probeScript = [
    'let evalCalls = 0;',
    "globalThis.Function = function () { evalCalls += 1; throw new EvalError('CSP_UNSAFE_EVAL_BLOCKED'); };",
    "globalThis.eval = function () { evalCalls += 1; throw new EvalError('CSP_UNSAFE_EVAL_BLOCKED'); };",
    `for (const u of ${JSON.stringify(urls)}) { await import(u); }`,
    `const { z } = await import(${JSON.stringify(zodJitlessUrl)});`,
    "if (!z.config().jitless) throw new Error('Expected jitless true');",
    'const parsed = z.object({ ok: z.boolean() }).safeParse({ ok: true });',
    "if (!parsed.success) throw new Error('Expected schema parse to succeed without eval');",
    'if (evalCalls !== 0) throw new Error(`Expected 0 Function/eval calls, got ${evalCalls}`);',
  ].join('\n');
  execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], { encoding: 'utf8' });
}

test('shared/zod-jitless.ts is the very first import of worker and play entrypoints', () => {
  assert.equal(existsSync(resolve(REPO_ROOT, 'web/play/zod-jitless.ts')), false, 'web/play/zod-jitless.ts removed');

  for (const entrypoint of ['worker/src/index.ts', 'web/play/index.ts']) {
    const lines = readRepo(entrypoint).split('\n');
    const firstImportIndex = lines.findIndex((line) => /^\s*import\s+/.test(line));
    assert.equal(firstImportIndex, 0, `${entrypoint}: line 1 must be the shared/zod-jitless import`);
    assert.match(
      lines[0] ?? '',
      /^import\s+['"]\.\.\/\.\.\/shared\/zod-jitless\.ts['"];?$/,
      `${entrypoint}: line 1 must import ../../shared/zod-jitless.ts before any schema-defining module`,
    );
  }
});

test('zero non-test files in shared/, web/, or worker/ import runtime values from zod directly', () => {
  const files: string[] = [];
  for (const dir of ['shared', 'web', 'worker']) walkSourceFiles(dir, files);
  assert.ok(files.length > 0);

  const violations: string[] = [];
  for (const rel of files) {
    if (rel === 'shared/zod-jitless.ts') continue;
    const src = readRepo(rel);
    for (const match of src.matchAll(
      /(?:import|require)\s*(?:\(\s*['"]zod(?:\/[^'"]*)?['"]\s*\)|([^;]*?)\s+from\s+['"]zod(?:\/[^'"]*)?['"])/g,
    )) {
      const clause = (match[1] ?? '').trim();
      if (/^type\s+/.test(clause)) continue;
      violations.push(rel);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Runtime zod imports must route through shared/zod-jitless.ts: ${violations.join(', ')}`,
  );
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

test('esbuild splitting bundle evaluates jitless before any schema chunk without unsafe-eval', async () => {
  const tempOut = mkdtempSync(join(tmpdir(), 'kn-zod-jitless-'));
  try {
    await build({
      absWorkingDir: REPO_ROOT,
      entryPoints: {
        'v2-demo-lab': 'web/demo/lab-runtime.ts',
        'v2-play': 'web/play/index.ts',
        'v2-lobby': 'web/lobby/index.ts',
      },
      outdir: tempOut,
      entryNames: '[name]',
      chunkNames: 'chunks/[name]-[hash]',
      bundle: true,
      splitting: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      minify: true,
      legalComments: 'none',
    });
    verifySplitBundleNoEvalAndOrder(tempOut);

    const stagedPlay = resolve(REPO_ROOT, 'web/static/dist/v2-play.js');
    if (existsSync(stagedPlay)) {
      verifySplitBundleNoEvalAndOrder(resolve(REPO_ROOT, 'web/static/dist'));
    }
  } finally {
    rmSync(tempOut, { recursive: true, force: true });
  }
});
