import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeStageMaxHeight,
  computeViewportSize,
  N64_BASE_HEIGHT,
  N64_BASE_WIDTH,
} from '../../web/play/viewport.ts';

test('computeStageMaxHeight enforces prod play.css 4:3 cap on desktop and gamepad-connected mobile', () => {
  assert.equal(N64_BASE_WIDTH, 320);
  assert.equal(N64_BASE_HEIGHT, 240);
  assert.equal(computeStageMaxHeight(1200, false), 900);
  assert.equal(computeStageMaxHeight(800, true, false), null);
  assert.equal(computeStageMaxHeight(800, true, true), 600);
  assert.equal(computeStageMaxHeight(0, false), null);
  assert.equal(computeStageMaxHeight(Number.NaN, false), null);
});

test('computeViewportSize handles desktop landscape/portrait 4:3 caps, mobile stretch vs 4:3, and gamepad override', () => {
  // Wide desktop landscape (1920x900) fits 4:3 within height (1200x900).
  assert.deepEqual(
    computeViewportSize({
      containerWidth: 1920,
      containerHeight: 900,
      aspectMode: '4:3',
      integerScale: false,
      isTouch: false,
    }),
    { width: 1200, height: 900, scale: 3.75 },
  );

  // Tall desktop portrait (800x1200) caps stage max-height at 800*3/4 = 600.
  assert.deepEqual(
    computeViewportSize({
      containerWidth: 800,
      containerHeight: 1200,
      aspectMode: '4:3',
      integerScale: false,
      isTouch: false,
    }),
    { width: 800, height: 600, scale: 2.5 },
  );

  // Even in 'stretch', desktop still enforces play.css max-height = containerWidth * 3 / 4.
  assert.deepEqual(
    computeViewportSize({
      containerWidth: 800,
      containerHeight: 1200,
      aspectMode: 'stretch',
      integerScale: true,
      isTouch: false,
    }),
    { width: 800, height: 600, scale: 2.5 },
  );

  // Touch mobile without gamepad fills full widescreen in 'stretch' (ignoring integerScale), fits 4:3 otherwise.
  assert.deepEqual(
    computeViewportSize({
      containerWidth: 844,
      containerHeight: 390,
      aspectMode: 'stretch',
      integerScale: true,
      isTouch: true,
      gamepadConnected: false,
    }),
    { width: 844, height: 390, scale: 390 / 240 },
  );
  assert.deepEqual(
    computeViewportSize({
      containerWidth: 844,
      containerHeight: 390,
      aspectMode: '4:3',
      integerScale: false,
      isTouch: true,
      gamepadConnected: false,
    }),
    { width: 520, height: 390, scale: 520 / 320 },
  );

  // Touch mobile WITH physical gamepad restores the 4:3 container cap in 'stretch'.
  assert.deepEqual(
    computeViewportSize({
      containerWidth: 400,
      containerHeight: 800,
      aspectMode: 'stretch',
      integerScale: false,
      isTouch: true,
      gamepadConnected: true,
    }),
    { width: 400, height: 300, scale: 1.25 },
  );
});

test('computeViewportSize computes exact integer scales with graceful sub-1x fallback and invalid input guards', () => {
  assert.deepEqual(
    computeViewportSize({
      containerWidth: 1280,
      containerHeight: 960,
      aspectMode: '4:3',
      integerScale: true,
      isTouch: false,
    }),
    { width: 1280, height: 960, scale: 4 },
  );
  assert.deepEqual(
    computeViewportSize({
      containerWidth: 1000,
      containerHeight: 800,
      aspectMode: '4:3',
      integerScale: true,
      isTouch: false,
    }),
    { width: 960, height: 720, scale: 3 },
  );
  // Tiny container (< 320x240) falls back smoothly to continuous 4:3 fit.
  assert.deepEqual(
    computeViewportSize({
      containerWidth: 200,
      containerHeight: 150,
      aspectMode: '4:3',
      integerScale: true,
      isTouch: false,
    }),
    { width: 200, height: 150, scale: 0.625 },
  );

  for (const bad of [
    { w: 0, h: 600 },
    { w: 800, h: 0 },
    { w: -320, h: 240 },
    { w: Number.NaN, h: 240 },
    { w: Number.POSITIVE_INFINITY, h: 240 },
  ]) {
    assert.deepEqual(
      computeViewportSize({
        containerWidth: bad.w,
        containerHeight: bad.h,
        aspectMode: '4:3',
        integerScale: false,
        isTouch: false,
      }),
      { width: 0, height: 0, scale: 0 },
    );
  }
});
