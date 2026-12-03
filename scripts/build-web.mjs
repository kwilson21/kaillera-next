// Build the TypeScript bundles into web/static/dist/ (gitignored).
// Run `npm run build` after fresh checkout or changes to web/src/ or v2 web/ modules.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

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
};

await Promise.all([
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
  }),
]);
