/**
 * Shared plumbing for the real-ROM browser gate runners (G1/G3/G4/G5/G6/G7/G8/G9/G11/G12).
 *
 * Everything here is fail-closed (K4): a missing required input terminates the process with exit code 1
 * and a `K4 FAIL-CLOSED:` line; it never skips green. Seeded negative-control mutants (`KN_G*_MUTANT`)
 * are validated against an explicit allow-list so a typo can never silently run the clean gate.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { chromium } from 'playwright';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));

export function failClosed(message) {
  console.error(`K4 FAIL-CLOSED: ${message}`);
  process.exit(1);
}

/** Reads a seeded-mutant env var; empty means "clean run"; an unknown value fails closed. */
export function readMutantEnv(name, allowed) {
  const raw = process.env[name] ?? '';
  if (raw === '') return '';
  if (!allowed.includes(raw)) {
    failClosed(`${name}="${raw}" is not a known seeded mutant (allowed: ${allowed.join(', ')}).`);
  }
  return raw;
}

/** Reads an enumerated env var (e.g. an SFU backend); empty -> `fallback`; an unknown value fails closed. */
export function readChoiceEnv(name, allowed, fallback) {
  const raw = process.env[name] ?? '';
  if (raw === '') return fallback;
  if (!allowed.includes(raw)) failClosed(`${name}="${raw}" is invalid (allowed: ${allowed.join(', ')}).`);
  return raw;
}

/** Reads a numeric env var; anything not a finite number >= `min` fails closed. */
export function readNumberEnv(name, fallback, min) {
  const raw = process.env[name];
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isFinite(value) || value < min) {
    failClosed(`${name} must be a number >= ${min} (got "${raw}").`);
  }
  return value;
}

/**
 * ROM bytes from `KN_ROM` (path) or, if unset, `KN_ROM_URL` (http/https). Neither present -> fail closed.
 * The URL path has one wall-clock deadline (`KN_ROM_FETCH_TIMEOUT_SEC`, default 300 s) covering the request AND
 * the body read, so a server that stalls after its headers or mid-body cannot hang the runner (AGENTS.md:24).
 */
export async function loadRomBytes() {
  const romPath = process.env.KN_ROM ?? '';
  const romUrl = process.env.KN_ROM_URL ?? '';
  if (romPath !== '') {
    if (!existsSync(romPath)) failClosed(`KN_ROM is set but does not exist (got "${romPath}").`);
    return { bytes: readFileSync(romPath), source: romPath };
  }
  if (romUrl !== '') {
    const timeoutSec = readNumberEnv('KN_ROM_FETCH_TIMEOUT_SEC', 300, 1);
    const signal = AbortSignal.timeout(timeoutSec * 1000);
    let response;
    let bytes;
    try {
      response = await fetch(romUrl, { signal });
      if (!response.ok) failClosed(`KN_ROM_URL fetch returned HTTP ${response.status}.`);
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (err) {
      if (signal.aborted) failClosed(`KN_ROM_URL fetch timed out after ${timeoutSec} s.`);
      failClosed(`KN_ROM_URL fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { bytes, source: romUrl };
  }
  return failClosed('KN_ROM (path) or KN_ROM_URL is required and neither is set.');
}

/**
 * `core/dist/<name>.{mjs,wasm}`; missing -> fail closed. `webgl2` is the shipping core. `null_video` is the
 * no-GL build of the same Mupen64Plus core, used ONLY as a dev knob on machines without a usable GPU.
 */
export function loadCoreDist(variant = 'webgl2') {
  const baseName = variant === 'null_video' ? 'kn_core_null_video_real' : 'kn_core_webgl2';
  const mjsPath = resolve(ROOT, `core/dist/${baseName}.mjs`);
  const wasmPath = resolve(ROOT, `core/dist/${baseName}.wasm`);
  if (!existsSync(mjsPath) || !existsSync(wasmPath)) {
    failClosed(
      `core/dist/${baseName}.{mjs,wasm} missing. Run core/build.sh ${variant === 'null_video' ? '' : '--webgl2 '}first.`,
    );
  }
  return { baseName, mjs: readFileSync(mjsPath), wasm: readFileSync(wasmPath) };
}

/** Bundles one repo TypeScript entry point into a browser ES module string (same-origin, no network). */
export async function bundleTsModule(entryPath) {
  const result = await esbuild.build({
    entryPoints: [resolve(ROOT, entryPath)],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
  });
  return result.outputFiles[0].text;
}

/** Nearest-rank percentile on a numeric array, rounded to 3 decimals (node side). */
export function percentile(values, q) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Number((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0).toFixed(3));
}

/**
 * Chromium launch: macOS uses ANGLE/Metal (the Mac ROM runner); everywhere else ANGLE/SwiftShader so the
 * WebGL2 OffscreenCanvas core also runs on headless Linux. `--disable-features=WebRtcHideLocalIpsWithMdns`
 * keeps same-page loopback ICE working in containers without mDNS.
 */
export async function launchGateChromium(extraArgs = []) {
  const gpuArgs =
    process.platform === 'darwin'
      ? // Software OpenH264 avoids macOS VideoToolbox H.264 encode stall on headless/locked displays while keeping Metal WebGL2.
        [
          '--use-gl=angle',
          '--use-angle=metal',
          '--enable-webgl',
          '--ignore-gpu-blocklist',
          '--disable-accelerated-video-encode',
        ]
      : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
  // Chromium refuses to start its sandbox as root (typical for CI containers); a root runner has no other option.
  const rootArgs = typeof process.getuid === 'function' && process.getuid() === 0 ? ['--no-sandbox'] : [];
  const launchOpts = {
    headless: true,
    args: [...gpuArgs, '--disable-features=WebRtcHideLocalIpsWithMdns', ...rootArgs, ...extraArgs],
  };
  if (process.env.KN_CHROME_PATH) {
    launchOpts.executablePath = process.env.KN_CHROME_PATH;
  } else if (process.env.KN_CHROME_CHANNEL) {
    launchOpts.channel = process.env.KN_CHROME_CHANNEL;
  } else if (process.platform === 'darwin' && existsSync('/Applications/Google Chrome.app')) {
    launchOpts.channel = 'chrome';
  }
  return chromium.launch(launchOpts);
}

/**
 * Same-origin gate server, with COOP/COEP by default (SharedArrayBuffer + crossOriginIsolated); pass
 * `{ isolation: false }` when the page must talk to a cross-origin server (e.g. LiveKit).
 * `routes` maps a path to `{ type, body }`; anything else invokes `onUnhandled(req, res, url)` if provided or 404s.
 * `server` is the underlying http.Server, for callers that also handle `upgrade` (WebSocket) requests.
 */
export async function startGateServer(routes, { isolation = true, onUnhandled } = {}) {
  const server = createServer(async (req, res) => {
    try {
      const url = (req.url ?? '/').split('?')[0];
      if (isolation) {
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      }
      const route = routes[url];
      if (!route) {
        if (onUnhandled) {
          await onUnhandled(req, res, url);
          return;
        }
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': route.type });
      res.end(route.body);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      } else {
        res.destroy();
      }
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { port, baseUrl: `http://127.0.0.1:${port}`, server, close: () => server.close() };
}

export const JS_TYPE = 'application/javascript; charset=utf-8';
export const HTML_TYPE = 'text/html; charset=utf-8';

/** Rejects after `ms` so a hung page can never hang a gate green or forever. */
export function withWatchdog(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} watchdog timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
