// Build the TypeScript bundles into web/static/dist/ (gitignored).
// Run `npm run build` after fresh checkout or changes to web/src/.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

const BUNDLES = [
  ['web/src/index.ts', 'web/static/dist/kn-core.js'],
  ['web/src/wake-art-entry.ts', 'web/static/dist/kn-wake-art.js'],
  ['web/src/site-entry.ts', 'web/static/dist/kn-site.js'],
  ['web/src/join-entry.ts', 'web/static/dist/kn-join.js'],
  ['web/src/landing-entry.ts', 'web/static/dist/kn-landing.js'],
];

await Promise.all(
  BUNDLES.map(([entry, outfile]) =>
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
);
