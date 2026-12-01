import { buildSync } from 'esbuild';
import { fileURLToPath } from 'node:url';

export function buildQualityObserver() {
  return buildSync({
    entryPoints: [fileURLToPath(new URL('./legacy-gameplay-quality.mjs', import.meta.url))],
    bundle: true,
    format: 'iife',
    globalName: 'legacyQuality',
    footer: { js: 'globalThis.__knLegacyQuality = legacyQuality;' },
    write: false,
  }).outputFiles[0].text;
}
