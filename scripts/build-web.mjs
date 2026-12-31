// Build the TypeScript bundles into web/static/dist/ (gitignored) and stage Worker assets in web/dist/.
// Run `npm run build` after fresh checkout or changes to web/src/ or v2 web/ modules.
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const metafileArgIdx = process.argv.indexOf('--metafile');
const metafilePath = metafileArgIdx >= 0 ? process.argv[metafileArgIdx + 1] : undefined;
if (metafileArgIdx >= 0 && (!metafilePath || metafilePath.startsWith('--'))) {
  throw new Error('Usage: node scripts/build-web.mjs [--metafile <path>]');
}
const emitV2Metafile = Boolean(metafilePath);

const LEGACY_IIFE_BUNDLES = [
  ['web/src/index.ts', 'web/static/dist/kn-core.js'],
  ['web/src/wake-art-entry.ts', 'web/static/dist/kn-wake-art.js'],
  ['web/src/site-entry.ts', 'web/static/dist/kn-site.js'],
  ['web/src/join-entry.ts', 'web/static/dist/kn-join.js'],
  ['web/src/landing-entry.ts', 'web/static/dist/kn-landing.js'],
];

const V2_ESM_ENTRIES = {
  'v2-demo-lab': 'web/demo/lab-runtime.ts',
  'v2-play': 'web/play/index.ts',
  'v2-lobby': 'web/lobby/index.ts',
  'v2-join': 'web/join/index.ts',
  'v2-landing': 'web/landing/index.ts',
  'v2-site': 'web/site/index.ts',
  'v2-admin': 'web/admin/index.ts',
};

const buildResults = await Promise.all([
  ...LEGACY_IIFE_BUNDLES.map(([entry, outfile]) =>
    build({
      absWorkingDir: root,
      entryPoints: [entry],
      outfile,
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
      minify: true,
      legalComments: 'none',
      logLevel: 'info',
    }),
  ),
  build({
    absWorkingDir: root,
    entryPoints: V2_ESM_ENTRIES,
    outdir: 'web/static/dist',
    entryNames: '[name]',
    chunkNames: 'chunks/[name]-[hash]',
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    logLevel: 'info',
    metafile: emitV2Metafile,
  }),
  build({
    absWorkingDir: root,
    entryPoints: ['web/workers/wasm-core-worker.ts'],
    outfile: 'web/static/dist/v2-core-worker.js',
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    logLevel: 'info',
    metafile: emitV2Metafile,
  }),
  build({
    absWorkingDir: root,
    entryPoints: ['web/demo/bench-worker.ts'],
    outfile: 'web/static/dist/v2-demo-bench-worker.js',
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    logLevel: 'info',
    metafile: emitV2Metafile,
  }),
  build({
    absWorkingDir: root,
    entryPoints: ['web/audio/sab-worklet-processor.ts'],
    outfile: 'web/static/dist/sab-worklet-processor.js',
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    logLevel: 'info',
    metafile: emitV2Metafile,
  }),
  build({
    absWorkingDir: root,
    entryPoints: ['web/site/coi-sw.ts'],
    outfile: 'web/static/dist/coi-sw.js',
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    logLevel: 'info',
    metafile: emitV2Metafile,
  }),
]);

if (emitV2Metafile && metafilePath) {
  const merged = { inputs: {}, outputs: {} };
  for (const res of buildResults.slice(LEGACY_IIFE_BUNDLES.length)) {
    if (!res.metafile) continue;
    for (const [key, info] of Object.entries(res.metafile.inputs)) {
      const existing = merged.inputs[key];
      if (!existing) {
        merged.inputs[key] = { ...info, imports: [...(info.imports ?? [])] };
      } else {
        const seen = new Set((existing.imports ?? []).map((imp) => `${imp.kind ?? ''}:${imp.path}`));
        const combined = [...(existing.imports ?? [])];
        for (const imp of info.imports ?? []) {
          const k = `${imp.kind ?? ''}:${imp.path}`;
          if (!seen.has(k)) {
            seen.add(k);
            combined.push(imp);
          }
        }
        existing.imports = combined;
      }
    }
    Object.assign(merged.outputs, res.metafile.outputs);
  }
  const resolvedMeta = resolve(root, metafilePath);
  const rootReal = realpathSync(root);
  const tmpReal = realpathSync(tmpdir());
  const runnerTemp = process.env.RUNNER_TEMP?.trim();
  const runnerTempReal = runnerTemp && existsSync(runnerTemp) ? realpathSync(runnerTemp) : null;
  const validRunnerTemp = runnerTemp && runnerTempReal && resolve(runnerTempReal, '..') !== runnerTempReal;
  const allowedReal = [
    rootReal,
    tmpReal,
    ...(process.platform !== 'win32' && existsSync('/tmp') ? [realpathSync('/tmp')] : []),
    ...(validRunnerTemp ? [runnerTempReal] : []),
  ];
  const allowedLexical = [
    root,
    tmpdir(),
    ...(process.platform !== 'win32' ? ['/tmp'] : []),
    ...(validRunnerTemp ? [resolve(runnerTemp)] : []),
    ...allowedReal,
  ];
  const parentDir = resolve(resolvedMeta, '..');
  const inside = (base, target) => {
    const cleanBase = base.length > 1 && base.endsWith(sep) ? base.slice(0, -1) : base;
    return target === cleanBase || target.startsWith(`${cleanBase}${sep}`);
  };
  if (!allowedLexical.some((b) => inside(b, resolvedMeta))) {
    throw new Error(`Refusing --metafile write outside workspace or tmpdir: ${resolvedMeta}`);
  }
  // Verify the nearest existing ancestor's realpath BEFORE mkdirSync so symlinks cannot create dirs outside allowed roots.
  let ancestor = parentDir;
  while (!existsSync(ancestor)) {
    const next = resolve(ancestor, '..');
    if (next === ancestor) break;
    ancestor = next;
  }
  if (!existsSync(ancestor) || !allowedReal.some((b) => inside(b, realpathSync(ancestor)))) {
    throw new Error(`Refusing --metafile write through symlink outside workspace or tmpdir: ${resolvedMeta}`);
  }
  mkdirSync(parentDir, { recursive: true });
  const realParent = realpathSync(parentDir);
  if (!allowedReal.some((b) => inside(b, realParent))) {
    throw new Error(`Refusing --metafile write through symlink outside workspace or tmpdir: ${resolvedMeta}`);
  }
  let isTargetLink = false;
  try {
    isTargetLink = lstatSync(resolvedMeta).isSymbolicLink();
  } catch {
    isTargetLink = false;
  }
  if (isTargetLink) {
    throw new Error(`Refusing --metafile write through symlink target: ${resolvedMeta}`);
  }
  writeFileSync(resolvedMeta, `${JSON.stringify(merged, null, 2)}\n`);
}

// Stage clean Cloudflare Worker static assets into web/dist/ (matching worker/wrangler.jsonc).
const workerAssetsDir = resolve(root, process.env.KN_WORKER_ASSETS_DIR ?? 'web/dist');
rmSync(workerAssetsDir, { recursive: true, force: true });
mkdirSync(resolve(workerAssetsDir, 'static'), { recursive: true });
mkdirSync(resolve(workerAssetsDir, 'workers'), { recursive: true });
mkdirSync(resolve(workerAssetsDir, 'audio'), { recursive: true });
cpSync(resolve(root, 'web/static/dist'), resolve(workerAssetsDir, 'static/dist'), { recursive: true });
cpSync(resolve(root, 'web/static/dist/v2-core-worker.js'), resolve(workerAssetsDir, 'workers/v2-core-worker.js'));
cpSync(
  resolve(root, 'web/static/dist/v2-demo-bench-worker.js'),
  resolve(workerAssetsDir, 'workers/v2-demo-bench-worker.js'),
);
cpSync(
  resolve(root, 'web/static/dist/sab-worklet-processor.js'),
  resolve(workerAssetsDir, 'audio/sab-worklet-processor.js'),
);
cpSync(resolve(root, 'web/static/dist/coi-sw.js'), resolve(workerAssetsDir, 'coi-sw.js'));

// Preserve original kaillera-next visual assets (landing.css, play.css, fonts, icons) in Worker Assets.
for (const staticAsset of [
  'landing.css',
  'play.css',
  'favicon.svg',
  'apple-touch-icon.png',
  'fonts',
  'version.json',
  'changelog.json',
  'neural_predictor_model.json',
  'og',
  'shots',
]) {
  const srcAbs = resolve(root, 'web/static', staticAsset);
  if (existsSync(srcAbs)) {
    cpSync(srcAbs, resolve(workerAssetsDir, 'static', staticAsset), { recursive: true });
  }
}

let assetVersion = '';
let assetCommit = '';
try {
  const parsed = JSON.parse(readFileSync(resolve(root, 'web/static/version.json'), 'utf8'));
  if (parsed && typeof parsed.version === 'string') assetVersion = parsed.version.replace(/[^0-9A-Za-z._-]/g, '');
  if (parsed && typeof parsed.commit === 'string') assetCommit = parsed.commit.replace(/[^0-9A-Za-z._-]/g, '');
} catch {
  // Missing version.json: leave assetVersion/assetCommit empty.
}

for (const [srcRel, dstRel] of [
  ['web/play/play-v2.html', 'play/play-v2.html'],
  ['web/play/play-v2.css', 'play/play-v2.css'],
  ['web/lobby/lobby-v2.html', 'lobby/lobby-v2.html'],
  ['web/lobby/lobby-v2.css', 'lobby/lobby-v2.css'],
  ['web/demo/lab.html', 'demo/lab.html'],
  ['web/demo/lab.css', 'demo/lab.css'],
  ['web/site/privacy-v2.html', 'privacy.html'],
  ['web/static/error-v2.html', 'static/error-v2.html'],
  ['web/join/join-v2.html', 'join.html'],
  ['web/landing/landing-v2.html', 'landing/landing-v2.html'],
  ['web/landing/landing-v2.css', 'landing/landing-v2.css'],
  ['web/site/site-v2.css', 'site/site-v2.css'],
  ['web/ui/controller-settings/controller-settings.css', 'ui/controller-settings/controller-settings.css'],
  ['web/ui/virtual-gamepad/vgp.css', 'ui/virtual-gamepad/vgp.css'],
  ['web/ui/virtual-gamepad/vgp-landscape.css', 'ui/virtual-gamepad/vgp-landscape.css'],
  ['web/ui/virtual-gamepad/vgp-portrait-media.css', 'ui/virtual-gamepad/vgp-portrait-media.css'],
  ['web/ui/virtual-gamepad/vgp-landscape-media.css', 'ui/virtual-gamepad/vgp-landscape-media.css'],
  ['web/ui/virtual-gamepad/vgp-design.css', 'ui/virtual-gamepad/vgp-design.css'],
  ['web/streaming/stream-viewer.css', 'streaming/stream-viewer.css'],
  ['web/admin/admin-v2.html', 'admin/admin-v2.html'],
  ['web/admin/admin-v2.css', 'admin/admin-v2.css'],
]) {
  const srcAbs = resolve(root, srcRel);
  const dstAbs = resolve(workerAssetsDir, dstRel);
  if (existsSync(srcAbs)) {
    mkdirSync(resolve(dstAbs, '..'), { recursive: true });
    if (dstRel.endsWith('.html')) {
      writeFileSync(
        dstAbs,
        readFileSync(srcAbs, 'utf8')
          .replaceAll('__KN_ASSET_VERSION__', assetVersion)
          .replaceAll('__KN_ASSET_COMMIT__', assetCommit),
      );
    } else {
      cpSync(srcAbs, dstAbs);
    }
  }
}

const coreDistDir = resolve(root, process.env.KN_CORE_DIST ?? 'core/dist');
if (process.env.KN_REQUIRE_CORE === '1') {
  const missing = ['kn_core_webgl2.mjs', 'kn_core_webgl2.wasm'].filter((n) => !existsSync(resolve(coreDistDir, n)));
  if (missing.length > 0) {
    throw new Error(`KN_REQUIRE_CORE=1 but ${missing.join(', ')} missing from ${coreDistDir}`);
  }
}
if (existsSync(coreDistDir)) {
  const coreFiles = [
    'kn_core_webgl2.mjs',
    'kn_core_webgl2.wasm',
    'kn_core_null_video.mjs',
    'kn_core_null_video.wasm',
    'core-manifest.json',
  ];
  for (const name of coreFiles) {
    const srcAbs = resolve(coreDistDir, name);
    if (existsSync(srcAbs)) {
      mkdirSync(resolve(workerAssetsDir, 'core'), { recursive: true });
      cpSync(srcAbs, resolve(workerAssetsDir, 'core', name));
    }
  }
}

// Optional GitHub Pages standby staging (activated strictly when KN_GH_PAGES_DIR is set).
const ghPagesDirRaw = process.env.KN_GH_PAGES_DIR?.trim() ?? '';
if (ghPagesDirRaw.length > 0) {
  const ghPagesDir = resolve(root, ghPagesDirRaw);
  if (ghPagesDir === root || ghPagesDir === '/' || ghPagesDir === resolve(root, '..')) {
    throw new Error(`Refusing unsafe KN_GH_PAGES_DIR target: ${ghPagesDir}`);
  }
  rmSync(ghPagesDir, { recursive: true, force: true });
  mkdirSync(ghPagesDir, { recursive: true });
  cpSync(workerAssetsDir, ghPagesDir, { recursive: true });

  const pageRoutes = [
    ['landing/landing-v2.html', 'index.html'],
    ['play/play-v2.html', 'play.html'],
    ['play/play-v2.html', 'play/index.html'],
    ['join.html', 'join.html'],
    ['join.html', 'join/index.html'],
    ['demo/lab.html', 'demo.html'],
    ['demo/lab.html', 'demo/index.html'],
    ['privacy.html', 'privacy.html'],
    ['privacy.html', 'privacy/index.html'],
    ['admin/admin-v2.html', 'admin.html'],
    ['admin/admin-v2.html', 'admin/index.html'],
    ['static/error-v2.html', 'error.html'],
    ['static/error-v2.html', '404.html'],
    ['static/apple-touch-icon.png', 'apple-touch-icon.png'],
    ['static/favicon.svg', 'favicon.svg'],
  ];
  const ghPagesMetaTags =
    '<meta name="kn-runtime-config" content="/runtime-config.json" />\n' +
    '    <meta name="kn-coi-sw" content="/coi-sw.js" />\n';
  for (const [srcRel, dstRel] of pageRoutes) {
    const srcAbs = resolve(workerAssetsDir, srcRel);
    const dstAbs = resolve(ghPagesDir, dstRel);
    if (existsSync(srcAbs)) {
      mkdirSync(resolve(dstAbs, '..'), { recursive: true });
      if (dstRel.endsWith('.html')) {
        const html = readFileSync(srcAbs, 'utf8');
        const injected = html.includes('</head>') ? html.replace('</head>', `    ${ghPagesMetaTags}  </head>`) : html;
        writeFileSync(dstAbs, injected);
      } else {
        cpSync(srcAbs, dstAbs);
      }
    }
  }

  writeFileSync(resolve(ghPagesDir, '.nojekyll'), '');
  writeFileSync(
    resolve(ghPagesDir, 'robots.txt'),
    'User-agent: *\nAllow: /\nDisallow: /play\nDisallow: /admin\nDisallow: /demo\n',
  );

  const cfgPath = resolve(root, process.env.KN_RUNTIME_CONFIG_FILE ?? 'deploy/openorange/failover-state.json');
  const rawCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  const validOrigin = (val, protos) => {
    if (typeof val !== 'string') return false;
    if (val === '') return true;
    try {
      const u = new URL(val);
      const expected = `${u.protocol}//${u.host}`;
      const isLoopback =
        u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]' || u.hostname === '::1';
      return (
        (u.origin === val || expected === val) &&
        (u.pathname === '/' || u.pathname === '') &&
        u.search === '' &&
        u.hash === '' &&
        u.username === '' &&
        u.password === '' &&
        (u.protocol === protos[0] || (u.protocol === protos[1] && isLoopback))
      );
    } catch {
      return false;
    }
  };
  if (
    !rawCfg ||
    typeof rawCfg !== 'object' ||
    !validOrigin(rawCfg.apiOrigin ?? '', ['https:', 'http:']) ||
    !validOrigin(rawCfg.wsOrigin ?? '', ['wss:', 'ws:'])
  ) {
    throw new Error(`Invalid runtime config in ${cfgPath}`);
  }
  const runtimeCfg = {
    apiOrigin: rawCfg.apiOrigin ?? '',
    wsOrigin: rawCfg.wsOrigin ?? '',
  };
  if (typeof rawCfg.activeTarget === 'string' && rawCfg.activeTarget.length > 0) {
    runtimeCfg.activeTarget = rawCfg.activeTarget;
  }
  if (rawCfg.sfuProvider === 'cloudflare-realtime' || rawCfg.sfuProvider === 'livekit') {
    runtimeCfg.sfuProvider = rawCfg.sfuProvider;
  }
  writeFileSync(resolve(ghPagesDir, 'runtime-config.json'), `${JSON.stringify(runtimeCfg, null, 2)}\n`);

  const cname = process.env.KN_GH_PAGES_CNAME?.trim() ?? '';
  if (cname.length > 0) {
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(cname) || cname.includes('..')) {
      throw new Error(`Invalid KN_GH_PAGES_CNAME: ${cname}`);
    }
    writeFileSync(resolve(ghPagesDir, 'CNAME'), `${cname}\n`);
  }
}
