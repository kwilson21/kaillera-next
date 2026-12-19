import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  FailoverStateSchema,
  buildDesecRrsetPatch,
  checkFreshBackup,
  diagnoseEndpoints,
  evaluatePreflightChecks,
  renderRuntimeConfig,
  runLiveVerify,
  runPreflight,
} from '../../scripts/failover.ts';

const NOMINAL_STATE = FailoverStateSchema.parse({
  activeTarget: 'cloudflare',
  frontendHost: 'cloudflare',
  apiOrigin: '',
  wsOrigin: '',
  sfuProvider: 'cloudflare-realtime',
  updatedAt: '2026-12-19T00:00:00Z',
  reason: 'nominal',
});

describe('v2 failover CLI contracts', () => {
  it('validates failover-state.json strictly and renders runtime-config overrides safely', () => {
    const repoState = FailoverStateSchema.parse(
      JSON.parse(readFileSync('deploy/openorange/failover-state.json', 'utf8')),
    );
    assert.equal(repoState.activeTarget, 'cloudflare');
    assert.equal(FailoverStateSchema.safeParse({ ...NOMINAL_STATE, extra: true }).success, false);

    assert.deepEqual(
      renderRuntimeConfig(NOMINAL_STATE, {
        target: 'home-box',
        apiOrigin: 'https://api.kaillera-next.thesuperhuman.us',
        sfuProvider: 'livekit',
      }),
      {
        activeTarget: 'home-box',
        apiOrigin: 'https://api.kaillera-next.thesuperhuman.us',
        wsOrigin: '',
        sfuProvider: 'livekit',
      },
    );
    assert.throws(() => renderRuntimeConfig(NOMINAL_STATE, { apiOrigin: 'http://evil.example' }));
    assert.throws(() => renderRuntimeConfig(NOMINAL_STATE, { wsOrigin: 'https://wrong.example' }));
  });

  it('builds validated deSEC DNS RRset patches and normalizes CNAME trailing dots', () => {
    assert.deepEqual(buildDesecRrsetPatch('api.kaillera-next', 'A', ['198.51.100.4'], 30), {
      subname: 'api.kaillera-next',
      type: 'A',
      ttl: 60,
      records: ['198.51.100.4'],
    });
    assert.deepEqual(buildDesecRrsetPatch('backup.kaillera-next', 'CNAME', ['kwilson21.github.io'], 120), {
      subname: 'backup.kaillera-next',
      type: 'CNAME',
      ttl: 120,
      records: ['kwilson21.github.io.'],
    });
    assert.throws(() => buildDesecRrsetPatch('bad name!', 'A', ['1.2.3.4']));
    assert.throws(() => buildDesecRrsetPatch('api', 'A', []));
    assert.throws(() =>
      execFileSync(process.execPath, ['scripts/failover.ts', 'render-config', '--api-origin', '--dry-run'], {
        stdio: 'pipe',
      }),
    );
    assert.throws(() =>
      execFileSync(process.execPath, ['scripts/failover.ts', 'render-config', '--sfu-provider', 'bogus'], {
        stdio: 'pipe',
      }),
    );
    assert.throws(() =>
      execFileSync(
        process.execPath,
        ['scripts/failover.ts', 'cutover', '--target', 'cloudflare', '--dns-domain', 'example.com', '--dry-run'],
        { stdio: 'pipe' },
      ),
    );
  });

  it('evaluates backup freshness, diagnose, preflight, and live verify fail-closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kn-backup-test-'));
    try {
      assert.equal(checkFreshBackup(dir, 48).ok, false);
      const nowMs = Date.parse('2026-12-19T12:00:00Z');
      writeFileSync(
        join(dir, 'latest.json'),
        JSON.stringify({ file: 'd1-20261219T100000Z.sql.gz.age', createdAt: '2026-12-19T10:00:00Z' }),
      );
      assert.equal(checkFreshBackup(dir, 48, nowMs).ok, true);
      assert.equal(checkFreshBackup(dir, 1, nowMs).ok, false);

      assert.equal(evaluatePreflightChecks([]).ok, false);

      const okFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === 'OPTIONS') {
          return new Response(null, {
            status: 204,
            headers: { 'Access-Control-Allow-Origin': 'https://backup.kaillera-next.thesuperhuman.us' },
          });
        }
        if (url.endsWith('/runtime-config.json')) {
          return Response.json({ activeTarget: 'home-box', apiOrigin: 'https://api.kaillera-next.thesuperhuman.us' });
        }
        return Response.json({ ok: true });
      };

      const diag = await diagnoseEndpoints(
        {
          cloudflareUrl: 'https://cf.example',
          pagesUrl: 'https://backup.kaillera-next.thesuperhuman.us',
          homeUrl: 'https://api.kaillera-next.thesuperhuman.us',
        },
        okFetch,
      );
      assert.equal(diag.ok, true);

      const pre = await runPreflight(
        {
          target: 'home-box',
          apiUrl: 'https://api.kaillera-next.thesuperhuman.us',
          pagesUrl: 'https://backup.kaillera-next.thesuperhuman.us',
          origin: 'https://backup.kaillera-next.thesuperhuman.us',
          backupDir: dir,
          maxBackupAgeHours: 48,
          nowMs,
        },
        okFetch,
      );
      assert.equal(pre.ok, true);

      const badCorsFetch: typeof fetch = async (input, init) => {
        if (init?.method === 'OPTIONS') return new Response(null, { status: 403 });
        return okFetch(input, init);
      };
      const badPre = await runPreflight(
        {
          target: 'home-box',
          apiUrl: 'https://api.kaillera-next.thesuperhuman.us',
          pagesUrl: 'https://backup.kaillera-next.thesuperhuman.us',
          origin: 'https://backup.kaillera-next.thesuperhuman.us',
        },
        badCorsFetch,
      );
      assert.equal(badPre.ok, false);

      const ver = await runLiveVerify(
        {
          target: 'home-box',
          pagesUrl: 'https://backup.kaillera-next.thesuperhuman.us',
          expectedApiOrigin: 'https://api.kaillera-next.thesuperhuman.us',
        },
        okFetch,
      );
      assert.equal(ver.ok, true);

      const mismatch = await runLiveVerify(
        {
          target: 'cloudflare',
          pagesUrl: 'https://backup.kaillera-next.thesuperhuman.us',
          expectedApiOrigin: '',
        },
        okFetch,
      );
      assert.equal(mismatch.ok, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stages GitHub Pages root routes, COI SW, .nojekyll, runtime-config.json, and CNAME cleanly', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'kn-gh-pages-test-'));
    const cfgFile = join(tmp, 'rt.json');
    const outDir = join(tmp, 'pages');
    mkdirSync(tmp, { recursive: true });
    writeFileSync(
      cfgFile,
      JSON.stringify({
        activeTarget: 'home-box',
        apiOrigin: 'https://api.kaillera-next.thesuperhuman.us',
        wsOrigin: '',
        sfuProvider: 'livekit',
      }),
    );
    try {
      execFileSync(process.execPath, ['scripts/build-web.mjs'], {
        env: {
          ...process.env,
          KN_WORKER_ASSETS_DIR: join(tmp, 'worker-assets'),
          KN_GH_PAGES_DIR: outDir,
          KN_RUNTIME_CONFIG_FILE: cfgFile,
          KN_GH_PAGES_CNAME: 'backup.kaillera-next.thesuperhuman.us',
        },
        stdio: 'pipe',
      });
      for (const rel of [
        'index.html',
        'play.html',
        'play/index.html',
        'join.html',
        'demo.html',
        'privacy.html',
        'admin.html',
        '404.html',
        '.nojekyll',
        'coi-sw.js',
        'runtime-config.json',
        'CNAME',
        'robots.txt',
      ]) {
        assert.equal(existsSync(join(outDir, rel)), true, `missing staged Pages file: ${rel}`);
      }
      assert.equal(readFileSync(join(outDir, 'CNAME'), 'utf8').trim(), 'backup.kaillera-next.thesuperhuman.us');
      const rt = JSON.parse(readFileSync(join(outDir, 'runtime-config.json'), 'utf8'));
      assert.equal(rt.apiOrigin, 'https://api.kaillera-next.thesuperhuman.us');
      assert.equal(rt.sfuProvider, 'livekit');
      for (const htmlFile of ['index.html', 'play.html', 'play/index.html', 'join.html', 'demo.html']) {
        const html = readFileSync(join(outDir, htmlFile), 'utf8');
        assert.match(html, /<meta name="kn-runtime-config" content="\/runtime-config\.json" \/>/);
        assert.match(html, /<meta name="kn-coi-sw" content="\/coi-sw\.js" \/>/);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
