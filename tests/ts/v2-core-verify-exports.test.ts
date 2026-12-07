import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface VerifyResult {
  readonly ok: boolean;
  readonly missing: string[];
  readonly exportCount: number;
}
interface VerifyExportsModule {
  readonly REQUIRED_WASM_EXPORTS: readonly string[];
  readonly verifyWasmExports: (bytes: Uint8Array, requiredExports?: readonly string[]) => VerifyResult;
}

const VERIFY_EXPORTS_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../core/verify-wasm-exports.mjs');
// SAFETY: core/verify-wasm-exports.mjs is plain ESM without a .d.mts; VerifyExportsModule mirrors its exports.
const { REQUIRED_WASM_EXPORTS, verifyWasmExports } = (await import(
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

function buildMinimalWasm(exportNames: readonly string[]): Uint8Array {
  const encoder = new TextEncoder();
  const exportPayload: number[] = [...encodeUleb128(exportNames.length)];
  for (const name of exportNames) {
    const utf8 = encoder.encode(name);
    exportPayload.push(...encodeUleb128(utf8.length), ...utf8);
    exportPayload.push(name === 'memory' ? 0x02 : 0x00, 0x00);
  }
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...encodeSection(1, [0x01, 0x60, 0x00, 0x00]),
    ...encodeSection(3, [0x01, 0x00]),
    ...encodeSection(5, [0x01, 0x00, 0x00]),
    ...encodeSection(7, exportPayload),
    ...encodeSection(10, [0x01, 0x02, 0x00, 0x0b]),
  ]);
}

describe('verify-wasm-exports', () => {
  it('passes when all 45 required exports are present', () => {
    assert.equal(REQUIRED_WASM_EXPORTS.length, 45);
    const wasm = buildMinimalWasm(REQUIRED_WASM_EXPORTS);
    const result = verifyWasmExports(wasm);
    assert.deepEqual(result, {
      ok: true,
      missing: [],
      exportCount: REQUIRED_WASM_EXPORTS.length,
    });
  });

  it('reports every missing export when any single required export is omitted', () => {
    for (const omitted of ['kn_rb_step', 'kn_host_rb_step', 'malloc', 'memory']) {
      const subset = REQUIRED_WASM_EXPORTS.filter((name) => name !== omitted);
      const result = verifyWasmExports(buildMinimalWasm(subset));
      assert.equal(result.ok, false);
      assert.deepEqual(result.missing, [omitted]);
    }
  });

  it('rejects invalid WASM magic bytes cleanly', () => {
    assert.throws(() => verifyWasmExports(new Uint8Array([0xde, 0xad, 0xbe, 0xef])));
  });

  it('CLI passes on valid WASM and fails non-zero on missing export or bad magic', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kn-verify-wasm-'));
    try {
      const validPath = join(dir, 'valid.wasm');
      const missingPath = join(dir, 'missing.wasm');
      const badPath = join(dir, 'bad.wasm');
      writeFileSync(validPath, buildMinimalWasm(REQUIRED_WASM_EXPORTS));
      writeFileSync(missingPath, buildMinimalWasm(REQUIRED_WASM_EXPORTS.filter((name) => name !== 'kn_predict_input')));
      writeFileSync(badPath, new Uint8Array([0x00, 0x01, 0x02, 0x03]));

      const okOut = execFileSync('node', ['core/verify-wasm-exports.mjs', validPath], {
        encoding: 'utf8',
      });
      assert.match(okOut, /Verified 45 required WASM exports/);

      assert.throws(
        () => execFileSync('node', ['core/verify-wasm-exports.mjs', missingPath], { stdio: 'pipe' }),
        /kn_predict_input/,
      );
      assert.throws(() => execFileSync('node', ['core/verify-wasm-exports.mjs', badPath], { stdio: 'pipe' }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
