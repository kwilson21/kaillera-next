import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_WASM_EXPORTS = [
  'kn_rb_init',
  'kn_rb_destroy',
  'kn_rb_step',
  'kn_rb_feed_input',
  'kn_rb_admission_install',
  'kn_rb_sample_confirmed_hash',
  'kn_rb_seek_ring_frame',
  'kn_rb_get_applied_tag',
  'kn_predict_input',
  'kn_rb_load_neural_weights',
  'kn_rb_set_neural_enabled',
  'kn_neural_predictor_default_on',
  'kn_neural_predictor_buffer',
  'kn_configure_neural_predictor',
  'kn_telemetry_init',
  'kn_telemetry_read_confirmed',
  'kn_telemetry_read_raw_live',
  'kn_host_bootstrap_init',
  'kn_host_load_rom',
  'kn_host_step_frame',
  'kn_host_get_default_vtbl',
  'kn_host_get_video_frame_count',
  'kn_host_get_audio_frame_count',
  'kn_host_audio_get_ptr',
  'kn_host_audio_get_frames',
  'kn_host_audio_clear',
  'kn_host_audio_get_rate',
  'kn_host_deinit',
  'kn_host_create_vtbl',
  'kn_host_destroy_vtbl',
  'kn_host_rb_init',
  'kn_host_rb_feed',
  'kn_host_rb_step',
  'kn_host_rb_get_rollbacks',
  'kn_host_rb_get_replay_frames',
  'kn_host_rb_get_frame',
  'kn_host_rb_rdram_hash',
  'kn_host_rb_cpu_hash',
  'kn_host_rb_sample_confirmed_hash',
  'kn_host_rb_destroy',
  'kn_get_rdram_ptr',
  'kn_get_rdram_size',
  'malloc',
  'free',
  'memory',
];

/**
 * Validates that `wasmBytes` parses as a valid WebAssembly module and exports every required symbol.
 */
export function verifyWasmExports(wasmBytes, requiredExports = REQUIRED_WASM_EXPORTS) {
  const bytes = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
  const mod = new WebAssembly.Module(bytes);
  const exports = WebAssembly.Module.exports(mod);
  const present = new Set(exports.map((entry) => entry.name));
  const missing = requiredExports.filter((name) => !present.has(name));
  return { ok: missing.length === 0, missing, exportCount: exports.length };
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const wasmPath = process.argv[2];
  if (!wasmPath) {
    console.error('Usage: node core/verify-wasm-exports.mjs <path-to-wasm>');
    process.exit(1);
  }
  try {
    const res = verifyWasmExports(readFileSync(wasmPath));
    if (!res.ok) {
      console.error(`Missing required WASM exports (${res.missing.length}): ${res.missing.join(', ')}`);
      process.exit(1);
    }
    console.log(`Verified ${REQUIRED_WASM_EXPORTS.length} required WASM exports (${res.exportCount} total).`);
  } catch (err) {
    console.error(`WASM export check failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
