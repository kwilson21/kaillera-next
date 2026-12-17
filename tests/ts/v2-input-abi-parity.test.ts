import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { INPUT_WIRE_VERSION } from '../../shared/constants.ts';
import { decodeInputPacket, encodeInputPacket, inputsEqual, type N64Input } from '../../shared/protocol/wire-codec.ts';
import { WIZARD_STEPS } from '../../web/input/remap-step.ts';
import {
  N64_BTN_A,
  N64_BTN_B,
  N64_BTN_DDOWN,
  N64_BTN_DLEFT,
  N64_BTN_DRIGHT,
  N64_BTN_DUP,
  N64_BTN_L,
  N64_BTN_R,
  N64_BTN_START,
  N64_BTN_Z,
} from '../../web/play/controls.ts';
import { computeKeyboardInput, DEFAULT_V2_KEYMAP, KEYBOARD_AXIS_MAX } from '../../web/play/keyboard-input.ts';
import { computeButtonsAndCStick, VGP_BUTTONS } from '../../web/ui/virtual-gamepad/vgp-buttons.ts';

const REPO_ROOT = new URL('../../', import.meta.url);
const readRepo = (rel: string): string => readFileSync(new URL(rel, REPO_ROOT), 'utf8');

const KEYCODE_TO_DOM_CODE = new Map<number, string>([
  [67, 'KeyC'],
  [88, 'KeyX'],
  [13, 'Enter'],
  [86, 'KeyV'],
  [38, 'ArrowUp'],
  [40, 'ArrowDown'],
  [37, 'ArrowLeft'],
  [39, 'ArrowRight'],
  [84, 'KeyT'],
  [89, 'KeyY'],
  [90, 'KeyZ'],
  [68, 'KeyD'],
  [65, 'KeyA'],
  [83, 'KeyS'],
  [87, 'KeyW'],
  [74, 'KeyJ'],
  [76, 'KeyL'],
  [75, 'KeyK'],
  [73, 'KeyI'],
]);

function parseProdKeymap(src: string): Map<string, number> {
  const body = /export const DEFAULT_N64_KEYMAP\s*=\s*\{([\s\S]*?)\}\s*satisfies\s*KeyMap;/.exec(src)?.[1];
  assert.ok(body, 'DEFAULT_N64_KEYMAP block not found in web/src/page/shared.ts');
  const map = new Map<string, number>();
  for (const m of body.matchAll(/^\s*(\d+)\s*:\s*(\d+)\s*,/gm)) {
    const keyCode = Number(m[1]);
    const bit = Number(m[2]);
    const code = KEYCODE_TO_DOM_CODE.get(keyCode);
    assert.ok(code, `Unmapped keyCode ${keyCode} in KEYCODE_TO_DOM_CODE`);
    map.set(code, bit);
  }
  return map;
}

test('C host (core/kn_host.c) and libretro patch match wire-codec 16-bit button + 4-axis ABI', () => {
  const hostC = readRepo('core/kn_host.c');
  assert.match(hostC, /static\s+int16_t\s+kn_host_input_state\s*\[4\]\s*\[24\]\s*;/);
  assert.match(
    hostC,
    /if\s*\(\s*device\s*==\s*1u\s*&&\s*id\s*<\s*16u\s*\)\s*return\s+kn_host_input_state\[port\]\[id\]\s*;/,
  );
  assert.match(
    hostC,
    /device\s*==\s*5u\s*&&\s*index\s*==\s*0u[\s\S]*kn_host_input_state\[port\]\[16\]\s*-\s*kn_host_input_state\[port\]\[17\][\s\S]*kn_host_input_state\[port\]\[18\]\s*-\s*kn_host_input_state\[port\]\[19\]/,
  );
  assert.match(
    hostC,
    /device\s*==\s*5u\s*&&\s*index\s*==\s*1u[\s\S]*kn_host_input_state\[port\]\[20\]\s*-\s*kn_host_input_state\[port\]\[21\][\s\S]*kn_host_input_state\[port\]\[22\]\s*-\s*kn_host_input_state\[port\]\[23\]/,
  );

  const patch = readRepo('build/patches/mupen64plus-headless-tick.patch');
  assert.match(
    patch,
    /for\s*\(\s*i\s*=\s*0\s*;\s*i\s*<\s*16\s*;\s*i\+\+\s*\)\s*\{\s*\n\+\s*simulate_input\(slot,\s*i,\s*\(buttons\s*>>\s*i\)\s*&\s*1\);/,
  );
  assert.match(patch, /\(double\)v\s*\*\s*\(32767\.0\s*\/\s*83\.0\)/);
  assert.match(patch, /kn_clamp_analog\(83\)/);
  for (const idx of [16, 17, 18, 19, 20, 21, 22, 23]) {
    assert.match(patch, new RegExp(`simulate_input\\(slot,\\s*${idx},`), `Missing simulate_input index ${idx}`);
  }
});

test('prod DEFAULT_N64_KEYMAP matches v2 keyboard-input and controls bit constants 1:1', () => {
  const prodSrc = readRepo('web/src/page/shared.ts');
  const maxMatch = /export const N64_MAX\s*=\s*(\d+)\s*;/.exec(prodSrc);
  assert.ok(maxMatch, 'N64_MAX not found in web/src/page/shared.ts');
  assert.equal(Number(maxMatch[1]), 83);
  assert.equal(KEYBOARD_AXIS_MAX, 83);

  const prodKeymap = parseProdKeymap(prodSrc);
  const v2Entries = Object.entries(DEFAULT_V2_KEYMAP);
  assert.equal(prodKeymap.size, v2Entries.length, 'Keymap entry count mismatch between prod and v2');
  for (const [code, bit] of v2Entries) {
    assert.equal(prodKeymap.get(code), bit, `Bit index mismatch for ${code}`);
  }

  assert.equal(N64_BTN_A, 1 << DEFAULT_V2_KEYMAP.KeyC);
  assert.equal(N64_BTN_B, 1 << DEFAULT_V2_KEYMAP.KeyX);
  assert.equal(N64_BTN_START, 1 << DEFAULT_V2_KEYMAP.Enter);
  assert.equal(N64_BTN_START, 1 << DEFAULT_V2_KEYMAP.KeyV);
  assert.equal(N64_BTN_DUP, 1 << DEFAULT_V2_KEYMAP.ArrowUp);
  assert.equal(N64_BTN_DDOWN, 1 << DEFAULT_V2_KEYMAP.ArrowDown);
  assert.equal(N64_BTN_DLEFT, 1 << DEFAULT_V2_KEYMAP.ArrowLeft);
  assert.equal(N64_BTN_DRIGHT, 1 << DEFAULT_V2_KEYMAP.ArrowRight);
  assert.equal(N64_BTN_L, 1 << DEFAULT_V2_KEYMAP.KeyT);
  assert.equal(N64_BTN_R, 1 << DEFAULT_V2_KEYMAP.KeyY);
  assert.equal(N64_BTN_Z, 1 << DEFAULT_V2_KEYMAP.KeyZ);
});

test('wire-codec round-trips all 16 button bits and +-83 axes losslessly', () => {
  const samples: N64Input[] = [];
  for (let bit = 0; bit < 16; bit += 1) {
    samples.push({ buttons: 1 << bit, lx: 83, ly: -83, cx: -83, cy: 83 });
  }
  samples.push({ buttons: 0xffff, lx: -83, ly: 83, cx: 83, cy: -83 });

  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i]!;
    const encoded = encodeInputPacket({
      version: INPUT_WIRE_VERSION,
      attemptId: 1,
      slot: i % 4,
      startFrame: 10 + i,
      ackFrame: 9 + i,
      frames: [sample],
    });
    const decoded = decodeInputPacket(encoded);
    assert.equal(decoded.ok, true);
    if (decoded.ok) {
      assert.equal(inputsEqual(decoded.packet.frames[0]!, sample), true, `Round-trip failed for sample #${i}`);
    }
  }
});

test('VGP_BUTTONS CL (bit 20, cSign: 1) and CR (bit 21, cSign: -1) match keyboard, remap, and libretro ABI', () => {
  const by = (l: string) => VGP_BUTTONS.find((b) => b.label === l);
  const [cl, cr, cd, cu] = [by('CL'), by('CR'), by('CD'), by('CU')];
  assert.ok(cl && cr && cd && cu);
  assert.deepEqual([cl.index, cl.cAxis, cl.cSign, cr.index, cr.cAxis, cr.cSign], [20, 'cx', 1, 21, 'cx', -1]);
  assert.deepEqual([cd.index, cd.cSign, cu.index, cu.cSign], [22, 1, 23, -1]);
  assert.equal(DEFAULT_V2_KEYMAP.KeyJ, 20);
  assert.equal(DEFAULT_V2_KEYMAP.KeyL, 21);
  assert.equal(computeKeyboardInput(new Set(['KeyJ'])).cx, KEYBOARD_AXIS_MAX);
  assert.equal(computeKeyboardInput(new Set(['KeyL'])).cx, -KEYBOARD_AXIS_MAX);
  assert.equal(computeButtonsAndCStick(new Set([20])).cx, KEYBOARD_AXIS_MAX);
  assert.equal(computeButtonsAndCStick(new Set([21])).cx, -KEYBOARD_AXIS_MAX);
  assert.equal(WIZARD_STEPS.find((s) => s.prompt === 'Press: C-Left')?.bit, 20);
  assert.equal(WIZARD_STEPS.find((s) => s.prompt === 'Press: C-Right')?.bit, 21);
});
