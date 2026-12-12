import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeGamepadProfile } from '../../web/input/gamepad-profile.ts';
import {
  capturedInput,
  cStickAxes,
  deadzoneRingRadius,
  deadzoneText,
  formatSlotPadOptions,
  gamepadBindingName,
  gameSettingKey,
  groupLabel,
  hundredthsFromSlider,
  invertKeyMap,
  isCButtonBit,
  isStickBit,
  keyMapWithKey,
  keyName,
  listeningText,
  padStatusText,
  percentText,
  profileAfterCapture,
  rangeFromSlider,
  rangeRingRadius,
  rangeText,
  resetStorageKeys,
  sameRangeKey,
  savedKeyboardMap,
  sensitivityText,
  settingScope,
  sliderHundredths,
} from '../../web/ui/controller-settings/logic.ts';
import {
  ANALOG_KEYS,
  DEFAULT_LEGACY_KEYMAP,
  KEYBOARD_MAP_KEY,
  N64_BUTTONS,
  RANGE_KEY,
  SENSITIVITY_KEY,
} from '../../web/ui/controller-settings/model.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('model constants and keyboard map decoding/collision handling handle valid and invalid inputs', () => {
  assert.equal(N64_BUTTONS.length, 18);
  assert.equal(new Set(N64_BUTTONS.map((b) => b.bit)).size, 18);
  assert.equal(DEFAULT_LEGACY_KEYMAP[67], 0);
  assert.equal(ANALOG_KEYS.length, 6);
  assert.equal(KEYBOARD_MAP_KEY, 'keyboard-mapping');
  assert.equal(RANGE_KEY, 'kn-analog-range');
  assert.equal(SENSITIVITY_KEY, 'kn-analog-sensitivity');

  for (const bad of [
    null,
    '',
    '{not-json',
    '[]',
    '"str"',
    '42',
    '{}',
    '{"0":0}',
    '{"065":0}',
    '{"12abc":3}',
    '{"9007199254740993":1}',
    '{"NaN":1}',
    '{"65":99}',
  ]) {
    assert.equal(savedKeyboardMap(bad), null, `expected null for ${String(bad)}`);
  }
  assert.deepEqual(savedKeyboardMap('{"65":0,"12abc":3,"066":2,"9007199254740993":4,"x":1,"66":-1,"67":24}'), {
    '65': 0,
  });

  const inverted = invertKeyMap({ '65': 0, '66': 1 });
  assert.deepEqual(inverted, { '0': 65, '1': 66 });

  // Collision removal: key 66 leaves bit 1 and takes bit 0 from key 65
  assert.deepEqual(keyMapWithKey({ '65': 0, '66': 1, '67': 2 }, 66, 0), { '66': 0, '67': 2 });
  // Invalid keyCode or out-of-range bit leaves map unchanged
  assert.deepEqual(keyMapWithKey({ '65': 0 }, 0, 1), { '65': 0 });
  assert.deepEqual(keyMapWithKey({ '65': 0 }, -5, 1), { '65': 0 });
  assert.deepEqual(keyMapWithKey({ '65': 0 }, 66, 99), { '65': 0 });

  assert.equal(keyName(13), 'Enter');
  assert.equal(keyName(67), 'C');
  assert.equal(keyName(53), '5');
  assert.equal(keyName(98), 'Num2');
  assert.equal(keyName(115), 'F4');
  assert.equal(keyName(999), '?');

  assert.equal(groupLabel('face'), 'face');
  assert.equal(groupLabel('dpad'), 'D-Pad');
  assert.equal(groupLabel('stick'), 'Analog Stick');
  assert.equal(groupLabel('cbutton'), 'C-Buttons');
  assert.equal(isStickBit(16), true);
  assert.equal(isStickBit(20), false);
  assert.equal(isCButtonBit(23), true);
  assert.equal(listeningText('keyboard', 0), 'Press a key...');
  assert.equal(listeningText('gamepad', 0), 'Press a button...');
  assert.equal(listeningText('gamepad', 19), 'Button or stick...');
});

test('gamepadBindingName, capturedInput, and profileAfterCapture respect priorities and axis edge cases', () => {
  assert.equal(gamepadBindingName(0, null), '—');
  const decoded = decodeGamepadProfile({
    buttons: { '0': 1 << 0, '2': 1 << 20 },
    axes: { stickX: { index: 0, bits: [16, 17] }, stickY: { index: 1 } },
    axisButtons: { '2': { pos: 1 << 21, neg: 1 << 20 }, '3': { pos: 1 << 22, neg: 1 << 23 } },
  });
  assert.ok(decoded);
  assert.equal(gamepadBindingName(0, decoded), 'Btn 0');
  assert.equal(gamepadBindingName(20, decoded), 'Btn 2'); // button beats axisButton
  assert.equal(gamepadBindingName(21, decoded), 'Axis2+');
  assert.equal(gamepadBindingName(16, decoded), 'Axis0+');
  assert.equal(gamepadBindingName(17, decoded), 'Axis0-');
  assert.equal(gamepadBindingName(18, decoded), '—'); // stickY without optional polarity bits

  // Button beats axis; plain button ignores axes; non-finite axes ignored; baseline delta > 0.3 required
  assert.deepEqual(capturedInput(16, [{ pressed: false }, { pressed: true }], [1, 0], [0, 0]), {
    kind: 'button',
    index: 1,
  });
  assert.equal(capturedInput(0, [{ pressed: false }], [1, -1], [0, 0]), null);
  assert.equal(capturedInput(16, [], [Number.NaN, 0.8], [0, 0.6]), null);
  assert.deepEqual(capturedInput(16, [], [0.9], [0.5]), { kind: 'axis', index: 0, positive: true });
  const held = new Set([0]);
  assert.equal(capturedInput(0, [{ pressed: true }, { pressed: false }], [0], [0], held), null);
  assert.equal(capturedInput(0, [{ pressed: false }], [0], [0], held), null);
  assert.deepEqual(capturedInput(0, [{ pressed: true }], [0], [0], held), { kind: 'button', index: 0 });

  // Button binding on stick bit preserves stick axis configured without optional bits
  const afterStickBtn = profileAfterCapture(decoded, 16, { kind: 'button', index: 4 });
  assert.equal(afterStickBtn.buttons['4'], 1 << 16);
  assert.equal(afterStickBtn.axes?.stickX, null);
  assert.deepEqual(afterStickBtn.axes?.stickY, { index: 1 });

  // Stick axis capture never duplicates [bit, bit] when pushed opposite of standard polarity
  const flippedStick = profileAfterCapture({ buttons: {} }, 16, { kind: 'axis', index: 0, positive: false });
  assert.deepEqual(flippedStick.axes?.stickX, { index: 0, bits: [17, 16] });

  // C-button axis capture sets bit and removes from other axes
  const afterC = profileAfterCapture(decoded, 21, { kind: 'axis', index: 4, positive: false });
  assert.equal(afterC.axisButtons?.['2']?.pos, 0);
  assert.equal(afterC.axisButtons?.['4']?.neg, 1 << 21);

  assert.deepEqual(cStickAxes(null), { cx: 2, cy: 3 });
  assert.deepEqual(cStickAxes(decoded.axisButtons), { cx: 2, cy: 3 });
  assert.deepEqual(cStickAxes({ '5': { pos: 1 << 23, neg: 1 << 22 } }), { cx: 2, cy: 5 });
});

test('slider math, clamping, storage reset keys, and slot formatting handle edge values cleanly', () => {
  assert.equal(rangeFromSlider('80'), 80);
  assert.equal(rangeFromSlider('0'), 10);
  assert.equal(rangeFromSlider('999'), 100);
  assert.equal(rangeFromSlider('not-a-num'), 66);
  assert.equal(rangeText(66), '66%');

  assert.equal(hundredthsFromSlider('150'), 1.5);
  assert.equal(hundredthsFromSlider('-5'), 0);
  assert.equal(hundredthsFromSlider('500'), 2);
  assert.equal(hundredthsFromSlider('bad'), 0);
  assert.equal(sliderHundredths(0.15), '15');
  assert.equal(sensitivityText(1.5), '1.5×');
  assert.equal(deadzoneText(0.15), '0.15');

  assert.equal(deadzoneRingRadius(56, 0), 2);
  assert.equal(deadzoneRingRadius(56, 0.25), 14);
  assert.equal(deadzoneRingRadius(56, Number.NaN), 2);
  assert.equal(rangeRingRadius(66), 37);
  assert.equal(rangeRingRadius(200), 56);
  assert.equal(rangeRingRadius(Number.NaN), 0);
  assert.equal(percentText(0.5), '  50%');
  assert.equal(percentText(-0.5), '-50%');
  assert.equal(percentText(Number.NaN), '   0%');

  assert.equal(settingScope(true), ['ga', 'me'].join(''));
  assert.equal(settingScope(false), 'global');
  assert.equal(gameSettingKey('HASH1', RANGE_KEY), 'kn-gamepad:HASH1:kn-analog-range');
  assert.equal(sameRangeKey('HASH1'), 'kn-gamepad:HASH1:kn-analog-range');
  assert.equal(sameRangeKey(null), RANGE_KEY);
  assert.deepEqual(resetStorageKeys(null), [...ANALOG_KEYS, KEYBOARD_MAP_KEY]);
  assert.equal(resetStorageKeys('HASH1').length, ANALOG_KEYS.length * 2 + 1);
  assert.ok(resetStorageKeys('HASH1').includes('kn-gamepad:HASH1:kn-deadzone-lx'));

  assert.equal(padStatusText('A'.repeat(50), 'Standard'), `${'A'.repeat(36)} (Standard)`);
  assert.deepEqual(
    formatSlotPadOptions([{ index: 1, id: 'Xbox (Vendor: 045e Product: 0b13)', profileName: 'Standard' }], (id) =>
      id.replace(/\s*\(.*\)/, ''),
    ),
    [{ index: 1, label: '#2: Xbox (Standard)' }],
  );
});

test('controller-settings model.ts and logic.ts obey <= 500 LOC, CSP, zero window.*, zero any', () => {
  for (const rel of ['web/ui/controller-settings/model.ts', 'web/ui/controller-settings/logic.ts']) {
    const src = readFileSync(join(ROOT, rel), 'utf8');
    const lines = src.split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeds 500 LOC (${lines})`);
    assert.equal(/\bwindow\./.test(src), false, `${rel} contains window.*`);
    assert.equal(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/.test(src), false, `${rel} uses innerHTML`);
    assert.equal(/\.style\./.test(src), false, `${rel} writes .style.*`);
    assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(src), false, `${rel} uses explicit any`);
  }
});
