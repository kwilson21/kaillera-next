import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { coldCore, coldImports } from '../fixtures/cold-core.mjs';
// Synthetic cold-core scenarios. No browser, ROM, emulated frames, or real transport.
// The sidecar codecs and apply function are extracted from each revision.
const rev = process.argv[2] || 'HEAD';
const seed = Number(process.argv[3] || 31001);
const file = (path) =>
  rev === 'HEAD'
    ? readFileSync(path)
    : execFileSync('git', ['show', `${rev}:${path}`], { maxBuffer: 32 * 1024 * 1024 });
const source = file('web/static/netplay-rollback.js').toString();
const glue = file('web/static/ejs/cores/mupen64plus_next_libretro.js').toString();
const wasmBytes = file('web/static/ejs/cores/mupen64plus_next_libretro.wasm');
const wasm = new WebAssembly.Module(wasmBytes);
const imports = coldImports(wasm);
const names = [
  '_malloc',
  '_free',
  '_kn_sync_read',
  '_kn_sync_write',
  '_kn_hle_save_to',
  '_kn_hle_restore_from',
  '_kn_hle_state_size',
  '_kn_pack_hidden_state_impl',
  '_kn_restore_hidden_state_impl',
];
const core = () => coldCore(wasm, imports, glue, names);
function snapshot(m) {
  const p = m._malloc(9 * 1024 * 1024),
    n = m._kn_sync_read(p, 9 * 1024 * 1024);
  assert.ok(n > 0);
  const out = m.HEAPU8.slice(p, p + n);
  m._free(p);
  return out;
}
function words(m) {
  const p = m._malloc(72);
  m._kn_pack_hidden_state_impl(p);
  const a = Array.from(m.HEAPU32.slice(p / 4, p / 4 + 18));
  m._free(p);
  return a;
}
function setWords(m, a) {
  const p = m._malloc(72);
  m.HEAPU32.set(a, p / 4);
  m._kn_restore_hidden_state_impl(p);
  m._free(p);
}
function hle(m) {
  const n = m._kn_hle_state_size(),
    p = m._malloc(n);
  m._kn_hle_save_to(p);
  const a = m.HEAPU8.slice(p, p + n);
  m._free(p);
  return a;
}
function setHle(m, a) {
  const p = m._malloc(a.length);
  m.HEAPU8.set(a, p);
  m._kn_hle_restore_from(p);
  m._free(p);
}
const slice = (a, b) => {
  const x = source.indexOf(a),
    y = source.indexOf(b, x + 1);
  assert.ok(x >= 0 && y > x, a);
  return source.slice(x, y);
};
const fixed = source.includes('  const _captureResyncExtras =');
function replay(actions) {
  const host = core(),
    guest = core();
  const p = guest._malloc(9 * 1024 * 1024);
  const c = vm.createContext({ mod: guest, host, Uint8Array, Uint32Array, Buffer });
  vm.runInContext(
    `
const window={EJS_emulator:{gameManager:{Module:mod}}},performance={now:()=>0};
let _frameNum=0,_lastAppliedRecoveryId=0,_syncBufPtr=${p},_syncBufSize=${9 * 1024 * 1024};
const _checkpoint=null;
const _hasKnSync=true,_syncLog=()=>{},ensureSyncBuffer=()=>{};
const recaptureManualRunner=()=>{throw Error('boundary')};
const uint8ToBase64=v=>Buffer.from(v).toString('base64'),base64ToUint8=v=>new Uint8Array(Buffer.from(v,'base64'));
${fixed ? slice('  const _captureHiddenStateWords =', '  // Cartridge save memory') : ''}
${slice('  const applySyncState =', '  // -- Init / Stop API')}
${fixed ? 'globalThis.capture=(transport)=>{const e=_captureResyncExtras(host);return transport===0?_resyncExtrasFromText(_resyncExtrasText(e)):_resyncExtrasFromFields(_resyncExtrasFields(e));};' : ''}
globalThis.apply=(bytes,extras)=>{try{applySyncState(bytes,0,false,0,extras)}catch(e){if(e.message==='boundary')return;throw e}throw Error('boundary not reached')};
`,
    c,
  );
  const digest = (x) => createHash('sha256').update(x).digest('hex');
  for (const [index, [kind, value]] of actions.entries()) {
    if (kind === 'host-hle' || kind === 'guest-hle') {
      const mod = kind === 'host-hle' ? host : guest,
        a = hle(mod);
      a[5] = value;
      setHle(mod, a);
    } else if (kind === 'host-word' || kind === 'guest-word') {
      const mod = kind === 'host-word' ? host : guest,
        a = words(mod);
      a[13] = value % 2;
      setWords(mod, a);
    } else if (kind === 'transfer') {
      const bytes = snapshot(host),
        extras = fixed ? c.capture(value % 2) : null;
      c.apply(bytes, extras);
      if (digest(hle(host)) !== digest(hle(guest))) return { failure: 'cross-peer-hle', index };
      if (JSON.stringify(words(host)) !== JSON.stringify(words(guest))) return { failure: 'cross-peer-hidden', index };
    } else throw Error(`unknown action ${kind}`);
  }
  return { failure: null, index: actions.length };
}
let state = seed >>> 0;
const random = () => {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return state >>> 16;
};
const kinds = ['host-hle', 'guest-hle', 'host-word', 'guest-word', 'transfer'];
const actions = process.argv[4]
  ? JSON.parse(process.argv[4])
  : Array.from({ length: 8 }, () => [kinds[random() % kinds.length], random() % 256]);
const { failure, index } = replay(actions);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
console.log(
  JSON.stringify({
    revision: rev,
    sourceSha256: sha256(source),
    wasmSha256: sha256(wasmBytes),
    seed,
    actions,
    failure,
    index,
  }),
);
