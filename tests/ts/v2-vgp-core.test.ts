import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  N64_BTN_A as CTRL_A,
  N64_BTN_B as CTRL_B,
  N64_BTN_DDOWN as CTRL_DDOWN,
  N64_BTN_DLEFT as CTRL_DLEFT,
  N64_BTN_DRIGHT as CTRL_DRIGHT,
  N64_BTN_DUP as CTRL_DUP,
  N64_BTN_L as CTRL_L,
  N64_BTN_R as CTRL_R,
  N64_BTN_START as CTRL_START,
  N64_BTN_Z as CTRL_Z,
} from '../../web/play/controls.ts';
import {
  buttonEdgeDistance,
  buttonIndex,
  buttonPlace,
  computeButtonsAndCStick,
  cornerRadius,
  findHitButtonIndex,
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
  pointNearButton,
  pointOnButton,
  slideChange,
  SLOP_PX,
  VGP_BUTTONS,
  VGP_C_AXIS_MAX,
  type VgpRect,
} from '../../web/ui/virtual-gamepad/vgp-buttons.ts';
import {
  DEADZONE,
  EDGE_EXPONENT,
  MAX_AXIS,
  N64_STICK_MAX,
  originOffset,
  pointInStickZone,
  STICK_RADIUS,
  stickOrigin,
  stickReading,
  SVG_KNOB_AT_REST,
  SVG_STICK_CENTER,
  svgKnobPosition,
} from '../../web/ui/virtual-gamepad/vgp-stick.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function makeRect(left: number, top: number, width: number, height: number): VgpRect {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

test('vgp-buttons bitmasks match controls.ts and C-buttons resolve with opposing cancellation', () => {
  assert.equal(N64_BTN_A, CTRL_A);
  assert.equal(N64_BTN_B, CTRL_B);
  assert.equal(N64_BTN_START, CTRL_START);
  assert.equal(N64_BTN_DUP, CTRL_DUP);
  assert.equal(N64_BTN_DDOWN, CTRL_DDOWN);
  assert.equal(N64_BTN_DLEFT, CTRL_DLEFT);
  assert.equal(N64_BTN_DRIGHT, CTRL_DRIGHT);
  assert.equal(N64_BTN_L, CTRL_L);
  assert.equal(N64_BTN_R, CTRL_R);
  assert.equal(N64_BTN_Z, CTRL_Z);

  assert.equal(VGP_BUTTONS.length, 14);
  assert.equal(buttonPlace('vgp-l'), 'shoulders');
  assert.equal(buttonPlace('vgp-z'), 'z');
  assert.equal(buttonPlace('vgp-start'), 'start');
  assert.equal(buttonPlace('vgp-du'), 'dpad');
  assert.equal(buttonPlace('vgp-a'), 'ab');
  assert.equal(buttonPlace('vgp-cu'), 'cbuttons');
  assert.equal(buttonPlace('vgp-unknown'), 'none');

  assert.equal(cornerRadius('50%'), 50);
  assert.equal(cornerRadius(''), 0);
  assert.equal(buttonIndex('12'), 12);
  assert.equal(buttonIndex(undefined), undefined);

  assert.deepEqual(computeButtonsAndCStick(new Set([0, 12, 20, 23])), {
    buttons: N64_BTN_A | N64_BTN_Z,
    cx: VGP_C_AXIS_MAX,
    cy: -VGP_C_AXIS_MAX,
  });
  assert.deepEqual(computeButtonsAndCStick(new Set([20, 21])), { buttons: 0, cx: 0, cy: 0 });
  assert.deepEqual(computeButtonsAndCStick(new Set([22, 23])), { buttons: 0, cx: 0, cy: 0 });

  const round = makeRect(100, 100, 60, 60);
  assert.equal(pointOnButton(round, 30, 130, 130), true);
  assert.equal(pointOnButton(round, 30, 102, 102), false);
  assert.equal(pointNearButton(round, 30, 165, 130, SLOP_PX), true);
  assert.equal(pointOnButton(makeRect(0, 0, 0, 0), 30, 0, 0), false);
  assert.deepEqual(slideChange(new Set([0]), new Set([0, 12])), { released: [], pressed: [12] });

  // Edge distance & nearest-button slop fallback on tap start (e.g. small pill Start button).
  const startPill = makeRect(170, 760, 48, 28);
  assert.equal(buttonEdgeDistance(startPill, 14, 194, 774), 0);
  assert.ok(Math.abs(buttonEdgeDistance(startPill, 14, 223, 774) - 5) < 1e-6);
  assert.ok(Math.abs(buttonEdgeDistance(startPill, 14, 194, 793) - 5) < 1e-6);
  assert.equal(buttonEdgeDistance(makeRect(0, 0, 0, 0), 14, 0, 0), Number.POSITIVE_INFINITY);

  const aBtn = { index: 0, box: makeRect(300, 540, 50, 50), radius: 25 };
  const bBtn = { index: 1, box: makeRect(244, 540, 50, 50), radius: 25 };
  const startEntry = { index: 3, box: startPill, radius: 14 };
  const unindexed = { index: undefined, box: startPill, radius: 14 };
  assert.equal(findHitButtonIndex([unindexed, startEntry], 223, 774, SLOP_PX), 3);
  assert.equal(findHitButtonIndex([startEntry], 230, 774, SLOP_PX), undefined);
  // Exact hit always beats neighbor slop; in the seam between A and B, nearest edge wins.
  assert.equal(findHitButtonIndex([aBtn, bBtn], 293, 565, SLOP_PX), 1);
  assert.equal(findHitButtonIndex([aBtn, bBtn], 296, 565, SLOP_PX), 1);
  assert.equal(findHitButtonIndex([aBtn, bBtn], 298, 565, SLOP_PX), 0);
});

test('vgp-stick computes deadzone, N64 curve, clamp, v2 lx/ly axes, and SVG knob coords', () => {
  const origin = { x: 200, y: 300 };
  const insideDz = stickReading(origin, origin.x + STICK_RADIUS * DEADZONE, origin.y);
  assert.equal(insideDz.right, 0);
  assert.equal(insideDz.lx, 0);
  assert.equal(insideDz.ly, 0);

  const half = stickReading(origin, origin.x + 25, origin.y);
  const expectedHalfOutput = Math.pow((0.5 - DEADZONE) / (1 - DEADZONE), EDGE_EXPONENT);
  assert.equal(half.right, Math.round(expectedHalfOutput * MAX_AXIS));
  assert.equal(half.lx, Math.round(expectedHalfOutput * N64_STICK_MAX));

  const full = stickReading(origin, origin.x + 500, origin.y);
  assert.equal(full.right, MAX_AXIS);
  assert.equal(full.lx, N64_STICK_MAX);
  assert.equal(full.knobX, STICK_RADIUS);

  const sensitive = stickReading(origin, origin.x + 25, origin.y, { sensitivity: 1.5 });
  assert.ok(sensitive.lx > half.lx);

  const svgAtRest = svgKnobPosition(0, 0);
  assert.deepEqual(svgAtRest, SVG_KNOB_AT_REST);
  const svgRight = svgKnobPosition(500, 0);
  assert.ok(svgRight.cx > SVG_STICK_CENTER && svgRight.cx <= 94);
  assert.equal(svgRight.cy, SVG_STICK_CENTER);

  // Floating-center clamping with 128px zone (margin = 14px) and 86px portrait zone (non-inverted margin = 0).
  const zone = makeRect(20, 500, 128, 128);
  const clampedOrigin = stickOrigin(zone, 21, 501);
  assert.deepEqual(clampedOrigin, { x: 34, y: 514 });
  assert.deepEqual(originOffset(zone, clampedOrigin), { x: -50, y: -50 });

  const portraitZone = makeRect(10, 400, 86, 86);
  const upperOrigin = stickOrigin(portraitZone, 53, 420);
  assert.deepEqual(upperOrigin, { x: 53, y: 420 });
  assert.equal(pointInStickZone(portraitZone, 53, 420), true);
  assert.equal(pointInStickZone(portraitZone, 53, 398), false);

  // Regression 1: Touching the upper half of an 86x86 portrait stick zone starts at neutral (0, 0)
  // and pulling down immediately emits +ly > 0 (never triggers -ly tap-jump).
  const onTouchDown = stickReading(upperOrigin, 53, 420);
  assert.equal(onTouchDown.lx, 0);
  assert.equal(onTouchDown.ly, 0);
  const pullDown = stickReading(upperOrigin, 53, 460);
  assert.equal(pullDown.lx, 0);
  assert.ok(pullDown.ly > 0);

  // Regression 2: 0.4 cardinal assist + floating origin keep horizontal dashes at full lx with ly === 0
  // even with slight vertical thumb arc, and keep small initial motion below walk until flick commits.
  const dashWithUpwardDrift = stickReading(origin, origin.x + 50, origin.y - 15);
  assert.equal(dashWithUpwardDrift.ly, 0);
  assert.ok(dashWithUpwardDrift.lx >= 75);
  assert.equal(stickReading(origin, origin.x + 15, origin.y - 50).lx, 0);
  const microFlick = stickReading(origin, origin.x + 11, origin.y);
  assert.ok(microFlick.lx < 10);
});

test('vgp-buttons and vgp-stick satisfy CSP, hygiene, and 500-LOC invariants', () => {
  for (const relPath of ['web/ui/virtual-gamepad/vgp-buttons.ts', 'web/ui/virtual-gamepad/vgp-stick.ts']) {
    const content = readFileSync(resolve(ROOT, relPath), 'utf8');
    assert.ok(content.split('\n').length <= 500, `${relPath} must be <= 500 LOC`);
    assert.equal(/\bwindow\.[A-Za-z_$]/.test(content), false, `${relPath} window.*`);
    assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(content), false, `${relPath} innerHTML`);
    assert.equal(/\.style\b|style\s*=/.test(content), false, `${relPath} inline style`);
    assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(content), false, `${relPath} explicit any`);
    assert.equal(/\bsetTimeout\s*\(/.test(content), false, `${relPath} setTimeout`);
  }
});
