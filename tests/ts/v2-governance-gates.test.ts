import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { checkLocViolations, countLines } from '../../scripts/check-governance.ts';
import { checkImportBoundaries } from '../../scripts/check-import-boundaries.ts';
import { checkScheduledJobs } from '../../scripts/check-scheduled-jobs.ts';
import { registerAdminRoutes } from '../../worker/src/http/admin-routes.ts';
import { createInMemoryR2Bucket } from '../../worker/src/http/api-schemas.ts';

function withRepo(fn: (put: (rel: string, body: string) => void, root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'kn-gov-'));
  const put = (rel: string, body: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  };
  try {
    fn(put, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const load = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

test('500-LOC gate counts trailing newline and flags web/play and web/lobby >500', () => {
  assert.equal(countLines('x\n'.repeat(500)), 500);
  withRepo((put, r) => {
    put('web/workers/engine-driver.ts', 'x\n'.repeat(500));
    assert.deepEqual(checkLocViolations(r, new Set()), []);
    put('web/play/over.ts', 'x\n'.repeat(501));
    put('web/lobby/over.ts', 'x\n'.repeat(501));
    const errs = checkLocViolations(r, new Set());
    assert.ok(errs.some((e) => e.includes('web/play/over.ts')) && errs.some((e) => e.includes('web/lobby/over.ts')));
  });
});

test('import boundaries catch SCC > 1, ui/streaming -> play, resync-in-tick, roster mutation', () => {
  withRepo((put, r) => {
    put('web/lobby/a.ts', "import './b.ts';\n");
    put('web/lobby/b.ts', "import './a.ts';\n");
    put('web/ui/c.ts', "import '../play/s.ts';\n");
    put('web/streaming/h.ts', "import '../play/s.ts';\n");
    put('web/netcode/rollback-session.ts', "import './auto-resync.ts';\n");
    put('web/transport/seat.ts', 'export const x = () => assignSeat(0);\n');
    const got = new Set<string>(checkImportBoundaries(r).map((v) => v.rule));
    const want = 'v2-acyclic-scc,ui-no-play,streaming-no-play,no-resync-in-tick,no-client-roster-authority'.split(',');
    for (const id of want) assert.ok(got.has(`boundary:${id}`), `missing ${id}`);
  });
});

test('K6 check flags bootstrap-initial stamps and passes live runId', () => {
  const iso = '2026-12-31T12:00:00Z';
  const r2 = 'governance/job-health/r2-orphan-sweep.json';
  const nn = 'governance/job-health/refresh-neural-predictor.json';
  withRepo((put, r) => {
    put('governance/gates.json', JSON.stringify({ ...load('governance/gates.json'), activePhase: '1B' }));
    put(nn, JSON.stringify({ ...load(nn), lastSuccessAt: iso }));
    put(r2, JSON.stringify({ ...load(r2), lastSuccessAt: iso, runId: 'bootstrap-initial' }));
    assert.ok(checkScheduledJobs(r, Date.parse(iso)).errors.some((e) => e.includes('bootstrap-initial')));
    put(r2, JSON.stringify({ ...load(r2), lastSuccessAt: iso, runId: '52976898910' }));
    assert.deepEqual(checkScheduledJobs(r, Date.parse(iso)).errors, []);
  });
});

test('POST /admin/api/r2-orphan-sweep requires bearer auth before running sweep', async () => {
  const app = new Hono();
  const stmt = { bind: () => stmt, all: async () => ({ results: [] }), run: async () => ({ success: true }) };
  const krecBucket = createInMemoryR2Bucket(() => 1_700_000_000_000);
  const deps = { adminKey: 'k', db: { prepare: () => stmt }, krecBucket, lobby: { listAdminRooms: async () => [] } };
  registerAdminRoutes(app, deps, () => 1_700_000_000_000);
  assert.equal((await app.request('/admin/api/r2-orphan-sweep', { method: 'POST' })).status, 401);
  assert.equal(await krecBucket.get('health-stamps/r2-orphan-sweep.json'), null);
  const res = await app.request('/admin/api/r2-orphan-sweep', {
    method: 'POST',
    headers: { Authorization: 'Bearer k' },
  });
  assert.equal(res.status, 200);
  assert.ok(await krecBucket.get('health-stamps/r2-orphan-sweep.json'));
});
