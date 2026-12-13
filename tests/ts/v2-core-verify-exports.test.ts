import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface VerifyResult {
  readonly ok: boolean;
  readonly missing: string[];
  readonly exportCount: number;
}
interface EmscriptenBundleResult {
  readonly ok: boolean;
  readonly missing: string[];
  readonly hasMemory: boolean;
  readonly funcExportCount: number;
  readonly requiredFuncCount: number;
}
interface VerifyExportsModule {
  readonly REQUIRED_WASM_EXPORTS: readonly string[];
  readonly verifyWasmExports: (bytes: Uint8Array, requiredExports?: readonly string[]) => VerifyResult;
  readonly verifyEmscriptenBundleExports: (
    bytes: Uint8Array,
    glueText: string,
    requiredExports?: readonly string[],
  ) => EmscriptenBundleResult;
}

const VERIFY_EXPORTS_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../core/verify-wasm-exports.mjs');
// SAFETY: core/verify-wasm-exports.mjs is plain ESM without a .d.mts; VerifyExportsModule mirrors its exports.
const { REQUIRED_WASM_EXPORTS, verifyWasmExports, verifyEmscriptenBundleExports } = (await import(
  pathToFileURL(VERIFY_EXPORTS_PATH).href
)) as VerifyExportsModule;

function encodeUleb128(value: number): number[] {
  const bytes: number[] = [];
  let rem = value >>> 0;
  do {
    let byte = rem & 0x7f;
    rem >>>= 7;
    if (rem !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (rem !== 0);
  return bytes;
}

function encodeSection(id: number, payload: number[]): number[] {
  return [id, ...encodeUleb128(payload.length), ...payload];
}

const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

function buildMinimalWasm(exportNames: readonly string[]): Uint8Array {
  const encoder = new TextEncoder();
  const exportPayload: number[] = [...encodeUleb128(exportNames.length)];
  for (const name of exportNames) {
    const utf8 = encoder.encode(name);
    exportPayload.push(...encodeUleb128(utf8.length), ...utf8, name === 'memory' ? 0x02 : 0x00, 0x00);
  }
  return new Uint8Array([
    ...WASM_HEADER,
    ...encodeSection(1, [0x01, 0x60, 0x00, 0x00]),
    ...encodeSection(3, [0x01, 0x00]),
    ...encodeSection(5, [0x01, 0x00, 0x00]),
    ...encodeSection(7, exportPayload),
    ...encodeSection(10, [0x01, 0x02, 0x00, 0x0b]),
  ]);
}

function buildGlueText(funcNames: readonly string[]): string {
  return funcNames
    .map((name, i) => {
      if (i % 4 === 0) return `Module["_${name}"] = wasmExports["f${i}"];`;
      if (i % 4 === 1) return `Module['_${name}'] = wasmExports['f${i}'];`;
      if (i % 4 === 2) return `Module._${name} = wasmExports.f${i};`;
      return `var _${name} = wasmExports.f${i};`;
    })
    .join('\n');
}

const MINIFIED_WASM_FUNCS = REQUIRED_WASM_EXPORTS.filter((n) => n !== 'memory').map((_, i) => `f${i}`);
const BUILD_SH_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../core/build.sh');

function parseBuildShWebgl2Exports(buildSh: string): string[] {
  const commonMatch = /^CORE_COMMON_FNS='([^']+)'/m.exec(buildSh);
  const webgl2Line = buildSh.split('\n').find((line) => line.startsWith('CORE_WEBGL2_EXPORTED_FNS='));
  assert.ok(commonMatch?.[1], 'CORE_COMMON_FNS missing in core/build.sh');
  assert.ok(webgl2Line, 'CORE_WEBGL2_EXPORTED_FNS missing in core/build.sh');
  const marker = 'CORE_COMMON_FNS},';
  const start = webgl2Line.indexOf(marker);
  const end = webgl2Line.lastIndexOf(']');
  assert.ok(start >= 0 && end > start, 'Unable to slice CORE_WEBGL2_EXPORTED_FNS');
  const rest = webgl2Line.slice(start + marker.length, end).replaceAll('\\"', '"');
  const parsed: unknown = JSON.parse(`[${commonMatch[1]},${rest}]`);
  assert.ok(Array.isArray(parsed) && parsed.every((item): item is string => typeof item === 'string'));
  return parsed.map((sym) => sym.replace(/^_/, ''));
}

describe('verify-wasm-exports', () => {
  it('stays in sync with CORE_WEBGL2_EXPORTED_FNS in core/build.sh (zero drift)', () => {
    const buildExports = parseBuildShWebgl2Exports(readFileSync(BUILD_SH_PATH, 'utf8'));
    assert.deepEqual(
      REQUIRED_WASM_EXPORTS.filter((name) => name !== 'memory'),
      buildExports,
    );
  });

  it('passes on unminified WASM with all 63 required exports and catches omissions', () => {
    assert.equal(REQUIRED_WASM_EXPORTS.length, 63);
    assert.deepEqual(verifyWasmExports(buildMinimalWasm(REQUIRED_WASM_EXPORTS)), {
      ok: true,
      missing: [],
      exportCount: 63,
    });
    for (const omitted of ['kn_rb_step', 'kn_host_rb_step', 'kn_set_controller_present_mask', 'malloc', 'memory']) {
      const res = verifyWasmExports(buildMinimalWasm(REQUIRED_WASM_EXPORTS.filter((n) => n !== omitted)));
      assert.equal(res.ok, false);
      assert.deepEqual(res.missing, [omitted]);
    }
  });

  it('passes on Emscripten -O3 minified WASM exports + .mjs glue and fails on missing glue/wasm exports', () => {
    const funcNames = REQUIRED_WASM_EXPORTS.filter((n) => n !== 'memory');
    const minifiedWasm = buildMinimalWasm([...MINIFIED_WASM_FUNCS, 'memory']);
    const fullGlue = buildGlueText(funcNames);
    assert.deepEqual(verifyEmscriptenBundleExports(minifiedWasm, fullGlue), {
      ok: true,
      missing: [],
      hasMemory: true,
      funcExportCount: 62,
      requiredFuncCount: 62,
    });
    const missingGlue = buildGlueText(funcNames.filter((n) => n !== 'kn_host_rb_step'));
    const glueFail = verifyEmscriptenBundleExports(minifiedWasm, missingGlue);
    assert.equal(glueFail.ok, false);
    assert.deepEqual(glueFail.missing, ['kn_host_rb_step']);

    const tooFewFuncs = verifyEmscriptenBundleExports(
      buildMinimalWasm([...MINIFIED_WASM_FUNCS.slice(0, 61), 'memory']),
      fullGlue,
    );
    assert.equal(tooFewFuncs.ok, false);
    assert.equal(tooFewFuncs.funcExportCount, 61);

    const noMemory = verifyEmscriptenBundleExports(buildMinimalWasm(MINIFIED_WASM_FUNCS), fullGlue);
    assert.equal(noMemory.ok, false);
    assert.equal(noMemory.hasMemory, false);
    assert.deepEqual(noMemory.missing, ['memory']);
  });

  it('rejects invalid WASM magic bytes cleanly', () => {
    assert.throws(() => verifyWasmExports(new Uint8Array([0xde, 0xad, 0xbe, 0xef])));
    assert.throws(() => verifyEmscriptenBundleExports(new Uint8Array([0xde, 0xad, 0xbe, 0xef]), ''));
  });

  it('CLI supports unminified, Emscripten glue, and --instantiate-mjs modes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kn-verify-wasm-'));
    try {
      const funcNames = REQUIRED_WASM_EXPORTS.filter((n) => n !== 'memory');
      const minWasmPath = join(dir, 'min.wasm');
      const gluePath = join(dir, 'min.mjs');
      const liveOkPath = join(dir, 'live-ok.mjs');
      const liveBadPath = join(dir, 'live-bad.mjs');
      const badWasmPath = join(dir, 'bad.wasm');

      writeFileSync(minWasmPath, buildMinimalWasm([...MINIFIED_WASM_FUNCS, 'memory']));
      writeFileSync(gluePath, buildGlueText(funcNames));
      writeFileSync(badWasmPath, new Uint8Array([0x00, 0x01, 0x02, 0x03]));
      const entries = funcNames.map((n) => `_${n}: () => 0`).join(',');
      writeFileSync(liveOkPath, `export default async () => ({ HEAPU8: new Uint8Array(8), ${entries} });`);
      writeFileSync(liveBadPath, `export default async () => ({ HEAPU8: new Uint8Array(8) });`);

      const out = execFileSync(
        'node',
        ['core/verify-wasm-exports.mjs', minWasmPath, gluePath, '--instantiate-mjs', liveOkPath],
        { encoding: 'utf8' },
      );
      assert.match(out, /Verified Emscripten WASM\+glue/);
      assert.match(out, /Verified live instantiation/);

      assert.throws(
        () =>
          execFileSync(
            'node',
            ['core/verify-wasm-exports.mjs', minWasmPath, gluePath, '--instantiate-mjs', liveBadPath],
            { stdio: 'pipe' },
          ),
        /Missing live instantiated exports/,
      );
      assert.throws(() =>
        execFileSync('node', ['core/verify-wasm-exports.mjs', badWasmPath, gluePath], { stdio: 'pipe' }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
