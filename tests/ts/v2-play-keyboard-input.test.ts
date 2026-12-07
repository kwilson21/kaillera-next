import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeKeyboardInput,
  createKeyboardInputTracker,
  DEFAULT_V2_KEYMAP,
  isMappedGameCode,
  KEYBOARD_AXIS_MAX,
  type KeyboardKeyMap,
} from '../../web/play/keyboard-input.ts';
import { DEFAULT_N64_KEYMAP, N64_MAX } from '../../web/src/page/shared.ts';

const CODE_TO_LEGACY_KEYCODE: ReadonlyArray<readonly [string, number]> = [
  ['KeyC', 67],
  ['KeyX', 88],
  ['Enter', 13],
  ['KeyV', 86],
  ['ArrowUp', 38],
  ['ArrowDown', 40],
  ['ArrowLeft', 37],
  ['ArrowRight', 39],
  ['KeyT', 84],
  ['KeyY', 89],
  ['KeyZ', 90],
  ['KeyD', 68],
  ['KeyA', 65],
  ['KeyS', 83],
  ['KeyW', 87],
  ['KeyJ', 74],
  ['KeyL', 76],
  ['KeyK', 75],
  ['KeyI', 73],
];

test('DEFAULT_V2_KEYMAP and KEYBOARD_AXIS_MAX match prod DEFAULT_N64_KEYMAP across all 19 bindings', () => {
  assert.equal(KEYBOARD_AXIS_MAX, N64_MAX);
  assert.equal(CODE_TO_LEGACY_KEYCODE.length, Object.keys(DEFAULT_N64_KEYMAP).length);
  assert.equal(CODE_TO_LEGACY_KEYCODE.length, Object.keys(DEFAULT_V2_KEYMAP).length);

  const v2Map: KeyboardKeyMap = DEFAULT_V2_KEYMAP;
  const prodMap: KeyboardKeyMap = DEFAULT_N64_KEYMAP;
  for (const [code, keyCode] of CODE_TO_LEGACY_KEYCODE) {
    assert.equal(isMappedGameCode(code), true, `${code} must be mapped`);
    const v2Bit = v2Map[code];
    assert.equal(v2Bit, prodMap[String(keyCode)], `${code} must match keyCode ${keyCode}`);

    const sample = computeKeyboardInput(new Set([code]));
    assert.ok(v2Bit !== undefined);
    if (v2Bit < 16) {
      assert.deepEqual(sample, { buttons: 1 << v2Bit, lx: 0, ly: 0, cx: 0, cy: 0 });
    } else if (v2Bit === 16 || v2Bit === 17) {
      assert.deepEqual(sample, { buttons: 0, lx: v2Bit === 16 ? N64_MAX : -N64_MAX, ly: 0, cx: 0, cy: 0 });
    } else if (v2Bit === 18 || v2Bit === 19) {
      assert.deepEqual(sample, { buttons: 0, lx: 0, ly: v2Bit === 18 ? N64_MAX : -N64_MAX, cx: 0, cy: 0 });
    } else if (v2Bit === 20 || v2Bit === 21) {
      assert.deepEqual(sample, { buttons: 0, lx: 0, ly: 0, cx: v2Bit === 20 ? N64_MAX : -N64_MAX, cy: 0 });
    } else {
      assert.deepEqual(sample, { buttons: 0, lx: 0, ly: 0, cx: 0, cy: v2Bit === 22 ? N64_MAX : -N64_MAX });
    }
  }

  assert.equal(isMappedGameCode('Space'), false);
  assert.equal(isMappedGameCode('toString'), false);
});

test('computeKeyboardInput cancels opposing analog and C-stick directions to 0', () => {
  assert.deepEqual(computeKeyboardInput(new Set(['KeyA', 'KeyD'])), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  assert.deepEqual(computeKeyboardInput(new Set(['KeyW', 'KeyS'])), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  assert.deepEqual(computeKeyboardInput(new Set(['KeyJ', 'KeyL'])), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  assert.deepEqual(computeKeyboardInput(new Set(['KeyI', 'KeyK'])), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  // Opposing stick cancellation does not drop held buttons.
  assert.deepEqual(computeKeyboardInput(new Set(['KeyA', 'KeyD', 'KeyC', 'KeyZ'])), {
    buttons: (1 << 0) | (1 << 12),
    lx: 0,
    ly: 0,
    cx: 0,
    cy: 0,
  });
});

test('createKeyboardInputTracker latches sub-frame taps once and preserves long holds until keyUp', () => {
  const tracker = createKeyboardInputTracker();
  assert.equal(tracker.keyDown('Space'), false);
  assert.equal(tracker.keyDown('KeyC'), true);
  tracker.keyUp('KeyC');
  assert.equal(tracker.heldCount(), 0);

  // Sticky tap surfaces ONCE on the next sample() even after keyUp.
  assert.deepEqual(tracker.sample(), { buttons: 1 << 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  assert.deepEqual(tracker.sample(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });

  // Long hold persists across samples until keyUp.
  tracker.keyDown('KeyD');
  assert.equal(tracker.sample().lx, KEYBOARD_AXIS_MAX);
  assert.equal(tracker.sample().lx, KEYBOARD_AXIS_MAX);
  tracker.keyUp('KeyD');
  assert.equal(tracker.sample().lx, 0);
});

test('handleBlur, handleVisibilityChange, and handleFocusState enforce focus/visibility/suppression rules', () => {
  const tracker = createKeyboardInputTracker();

  // handleBlur clears BOTH held and recentlyPressed sticky taps.
  tracker.keyDown('KeyX');
  tracker.keyDown('KeyC');
  tracker.keyUp('KeyC');
  tracker.handleBlur();
  assert.equal(tracker.heldCount(), 0);
  assert.deepEqual(tracker.sample(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });

  // handleVisibilityChange(false) keeps holds; handleVisibilityChange(true) clears both held & sticky.
  tracker.keyDown('KeyZ');
  tracker.handleVisibilityChange(false);
  assert.equal(tracker.sample().buttons, 1 << 12);
  tracker.keyDown('KeyC');
  tracker.keyUp('KeyC');
  tracker.handleVisibilityChange(true);
  assert.deepEqual(tracker.sample(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });

  // Suppressed (e.g. remap wizard open) returns zero without losing held state once re-enabled.
  tracker.keyDown('KeyD');
  assert.deepEqual(tracker.handleFocusState({ focused: true, visible: true, suppressed: true }), {
    buttons: 0,
    lx: 0,
    ly: 0,
    cx: 0,
    cy: 0,
  });
  assert.equal(tracker.handleFocusState({ focused: true, visible: true, suppressed: false }).lx, KEYBOARD_AXIS_MAX);

  // Unfocused or hidden clears both held & sticky.
  assert.deepEqual(tracker.handleFocusState({ focused: false, visible: true }), {
    buttons: 0,
    lx: 0,
    ly: 0,
    cx: 0,
    cy: 0,
  });
  assert.equal(tracker.heldCount(), 0);
});
