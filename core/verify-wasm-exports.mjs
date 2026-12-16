import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REQUIRED_WASM_EXPORTS = `
  kn_rb_init kn_rb_destroy kn_rb_step kn_rb_feed_input kn_rb_seal_slot kn_rb_admission_install
  kn_rb_export_snapshot kn_rb_install_snapshot kn_rb_install_resync_snapshot
  kn_rb_sample_confirmed_hash kn_rb_seek_ring_frame kn_rb_get_applied_tag kn_predict_input
  kn_rb_load_neural_weights kn_rb_set_neural_enabled kn_neural_predictor_default_on
  kn_neural_predictor_buffer kn_configure_neural_predictor kn_telemetry_init
  kn_telemetry_read_confirmed kn_telemetry_read_raw_live malloc free
  kn_host_bootstrap_init kn_host_load_rom kn_host_step_frame kn_host_get_default_vtbl
  kn_host_get_video_frame_count kn_host_get_audio_frame_count kn_host_audio_get_ptr
  kn_host_audio_get_frames kn_host_audio_clear kn_host_audio_get_rate kn_host_deinit
  kn_host_create_vtbl kn_host_destroy_vtbl kn_host_rb_init kn_host_rb_init_streaming
  kn_host_rb_feed kn_host_rb_seal kn_host_rb_set_neural_enabled
  kn_host_rb_get_highest_contiguous kn_host_rb_step kn_host_rb_get_rollbacks
  kn_host_rb_get_replay_frames kn_host_rb_get_frame kn_host_rb_rdram_hash
  kn_host_rb_cpu_hash kn_host_rb_sample_confirmed_hash kn_host_rb_export_snapshot
  kn_host_rb_install_snapshot kn_host_rb_install_resync_snapshot kn_host_set_early_video
  kn_host_get_early_video_frames kn_host_set_res_factor kn_host_read_session_save kn_host_write_session_save
  kn_host_rb_destroy kn_get_rdram_ptr kn_get_rdram_size kn_set_controller_present_mask
  kn_host_cheat_reset kn_host_cheat_set memory
`
  .trim()
  .split(/\s+/);

function parseWasmExports(wasmBytes) {
  const bytes = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
  return WebAssembly.Module.exports(new WebAssembly.Module(bytes));
}

function glueDefinesExport(glueText, funcName) {
  const sym = `_${funcName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;
  return new RegExp(`(?:["']${sym}["']|\\.${sym}\\b|\\b${sym}\\s*=)`).test(glueText);
}

/** Validates an unminified WASM module directly exports every required symbol. */
export function verifyWasmExports(wasmBytes, requiredExports = REQUIRED_WASM_EXPORTS) {
  const exports = parseWasmExports(wasmBytes);
  const present = new Set(exports.map((entry) => entry.name));
  const missing = requiredExports.filter((name) => !present.has(name));
  return { ok: missing.length === 0, missing, exportCount: exports.length };
}

/** Validates a minified Emscripten `-O3` WASM module + `.mjs` glue exposes all required exports. */
export function verifyEmscriptenBundleExports(wasmBytes, glueText, requiredExports = REQUIRED_WASM_EXPORTS) {
  const exports = parseWasmExports(wasmBytes);
  const requiredFuncExports = requiredExports.filter((name) => name !== 'memory');
  const hasMemory = !requiredExports.includes('memory') || exports.some((e) => e.kind === 'memory');
  const funcExportCount = exports.filter((e) => e.kind === 'function').length;
  const missing = requiredFuncExports.filter((name) => !glueDefinesExport(glueText, name));
  if (!hasMemory) missing.push('memory');
  const ok = hasMemory && funcExportCount >= requiredFuncExports.length && missing.length === 0;
  return { ok, missing, hasMemory, funcExportCount, requiredFuncCount: requiredFuncExports.length };
}

/** Dynamically imports and instantiates a Node-capable Emscripten `.mjs` factory and checks live exports. */
export async function verifyInstantiatedEmscriptenModule(mjsPath, requiredExports = REQUIRED_WASM_EXPORTS) {
  const factoryMod = await import(pathToFileURL(resolve(mjsPath)).href);
  if (typeof factoryMod.default !== 'function') {
    throw new Error(`Expected default Emscripten factory export in ${mjsPath}`);
  }
  const mod = await factoryMod.default();
  const missing = requiredExports.filter((name) =>
    name === 'memory' ? !(mod?.HEAPU8 instanceof Uint8Array) : typeof mod?.[`_${name}`] !== 'function',
  );
  return { ok: missing.length === 0, missing };
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

async function main() {
  const positional = [];
  let instantiateMjsPath = null;
  for (let i = 2; i < process.argv.length; i += 1) {
    if (process.argv[i] === '--instantiate-mjs') {
      instantiateMjsPath = process.argv[++i] ?? '';
      if (!instantiateMjsPath) fail('Missing path after --instantiate-mjs');
    } else {
      positional.push(process.argv[i]);
    }
  }
  const [wasmPath, gluePath] = positional;
  if (!wasmPath)
    fail('Usage: node core/verify-wasm-exports.mjs <wasm-path> [mjs-glue-path] [--instantiate-mjs <node-mjs-path>]');
  try {
    const wasmBytes = readFileSync(wasmPath);
    if (gluePath) {
      const res = verifyEmscriptenBundleExports(wasmBytes, readFileSync(gluePath, 'utf8'));
      if (!res.ok)
        fail(
          `Emscripten bundle verification failed (hasMemory=${res.hasMemory}, funcs=${res.funcExportCount}/${res.requiredFuncCount}, missing=${res.missing.join(', ')})`,
        );
      console.log(`Verified Emscripten WASM+glue (${res.funcExportCount} wasm funcs, memory present).`);
    } else {
      const res = verifyWasmExports(wasmBytes);
      if (!res.ok) fail(`Missing required WASM exports (${res.missing.length}): ${res.missing.join(', ')}`);
      console.log(`Verified ${REQUIRED_WASM_EXPORTS.length} required WASM exports (${res.exportCount} total).`);
    }
    if (instantiateMjsPath) {
      const live = await verifyInstantiatedEmscriptenModule(instantiateMjsPath);
      if (!live.ok) fail(`Missing live instantiated exports (${live.missing.length}): ${live.missing.join(', ')}`);
      console.log(`Verified live instantiation of ${instantiateMjsPath} (${REQUIRED_WASM_EXPORTS.length} symbols).`);
    }
  } catch (err) {
    fail(`WASM export check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  void main();
}
