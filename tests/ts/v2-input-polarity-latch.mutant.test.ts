import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const urlOf = (rel: string): string => pathToFileURL(resolve(ROOT, rel)).href;

function withMutated(rel: string, mutate: (s: string) => string, check: string, label: string): void {
  const dir = mkdtempSync(join(tmpdir(), `kn-input-pol-${label}-`));
  const run = (mod: string): number => {
    const p = join(dir, 'run.mjs');
    writeFileSync(p, check.replace('__MOD__', JSON.stringify(mod)), 'utf8');
    return spawnSync(process.execPath, [p], { cwd: ROOT, encoding: 'utf8' }).status ?? -1;
  };
  try {
    const orig = readFileSync(resolve(ROOT, rel), 'utf8');
    const mut = mutate(orig);
    assert.notEqual(mut, orig, `Mutant ${label} did not alter ${rel}`);
    const mutFile = join(dir, 'mutant.ts');
    writeFileSync(mutFile, mut, 'utf8');
    assert.equal(run(urlOf(rel)), 0, `Clean check failed for ${label}`);
    assert.notEqual(run(pathToFileURL(mutFile).href), 0, `K4 FAILURE: ${label} not caught`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('K4 input polarity/latch mutants fail RED: CL/CR polarity inversion and dropped WORD_LATCHED_C', () => {
  const vgpCheck = `import assert from 'node:assert/strict';import { computeButtonsAndCStick, VGP_BUTTONS, VGP_C_AXIS_MAX } from __MOD__;
const cl = VGP_BUTTONS.find((b) => b.label === 'CL'), cr = VGP_BUTTONS.find((b) => b.label === 'CR');
assert.deepEqual([cl?.index, cl?.cSign, cr?.index, cr?.cSign], [20, 1, 21, -1]); assert.equal(computeButtonsAndCStick(new Set([20])).cx, VGP_C_AXIS_MAX); assert.equal(computeButtonsAndCStick(new Set([21])).cx, -VGP_C_AXIS_MAX);`;
  const vgpMut = (s: string): string =>
    s
      .replace('cSign: 1,\n  },\n  {\n    index: 21', 'cSign: -1,\n  },\n  {\n    index: 20')
      .replace('cSign: -1,\n  },\n]);', 'cSign: 1,\n  },\n]);');
  withMutated('web/ui/virtual-gamepad/vgp-buttons.ts', vgpMut, vgpCheck, 'vgp-cl-cr');

  const gmCheck = `import assert from 'node:assert/strict';import { createGamepadManager } from __MOD__;
const st = new Map(), pad = { id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)', mapping: 'standard', connected: true, buttons: Array.from({ length: 18 }, () => ({ pressed: false })), axes: [0, 0, 1, 0] };
const gm = createGamepadManager({ getGamepads: () => [pad], storage: { getItem: (k) => st.get(k) ?? null, setItem: (k, v) => void st.set(k, v), removeItem: (k) => void st.delete(k) }, getRomHash: () => null, now: () => 0, listen: () => {}, unlisten: () => {}, every: () => () => {}, warn: () => {} });
gm.saveGamepadProfile(pad.id, { buttons: { 4: 1 << 20, 5: 1 << 21 }, axes: { stickX: { index: 0, bits: [16, 17] }, stickY: { index: 1, bits: [18, 19] } }, axisButtons: { 2: { pos: 1 << 21, neg: 1 << 20 }, 3: { pos: 1 << 22, neg: 1 << 23 } } });
gm.start({ playerSlot: 0 }); assert.equal(gm.readGamepad(0)?.cx, -83); pad.axes = [0, 0, 0, 0]; pad.buttons[4] = { pressed: true }; assert.equal(gm.readGamepad(0)?.cx, 83); gm.stop();`;
  const gmMut = (s: string): string =>
    s
      .replace('../../shared/protocol/wire-codec.ts', urlOf('shared/protocol/wire-codec.ts'))
      .replace('./gamepad-axes.ts', urlOf('web/input/gamepad-axes.ts'))
      .replace('./gamepad-profile.ts', urlOf('web/input/gamepad-profile.ts'))
      .replace('./input-sab.ts', urlOf('web/input/input-sab.ts'))
      .replace("snapDigital(-readAxis('cx', ai),", "snapDigital(readAxis('cx', ai),")
      .replace('const cl = buttons & (1 << 20);', 'const cr = buttons & (1 << 20);')
      .replace('const cr = buttons & (1 << 21);', 'const cl = buttons & (1 << 21);');
  withMutated('web/input/gamepad-manager.ts', gmMut, gmCheck, 'gm-cl-cr');
  const sabCheck = `import assert from 'node:assert/strict';import { createInputSab, InputSabReader, InputSabWriter } from __MOD__;const s=createInputSab(),w=new InputSabWriter(s),r=new InputSabReader(s);w.publish({buttons:0,lx:0,ly:0,cx:80,cy:0});w.publish({buttons:0,lx:0,ly:0,cx:0,cy:0});assert.equal(r.consumeForward().cx,80);`;
  const sabMut = (s: string): string =>
    s
      .replace('../../shared/protocol/wire-codec.ts', urlOf('shared/protocol/wire-codec.ts'))
      .replace('if (cx !== 0 || cy !== 0) {', 'if (false && (cx !== 0 || cy !== 0)) {');
  withMutated('web/input/input-sab.ts', sabMut, sabCheck, 'sab-latched-c');
});
