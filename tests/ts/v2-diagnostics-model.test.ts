import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  audioTransition,
  buildLogDumpText,
  captureButtonText,
  captureEnabledFrom,
  captureStatusText,
  diagnosticOptions,
  hashPixels,
  measureCanvasHealth,
  RESET_COMBO_MASK,
  resetComboActive,
  screenshotCrop,
  shouldUploadOgPreview,
  urlForcesCaptureOff,
} from '../../web/play/diagnostics-model.ts';

function solidRgba(r: number, g: number, b: number, count = 16): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i += 1) {
    buf[i * 4] = r;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = b;
    buf[i * 4 + 3] = 255;
  }
  return buf;
}

describe('v2 diagnostics-model', () => {
  it('computes reset combo state and scopes URL/storage debug switches to localhost', () => {
    assert.equal(RESET_COMBO_MASK, (1 << 0) | (1 << 1) | (1 << 11) | (1 << 12));
    assert.equal(resetComboActive(true, true, true), true);
    assert.equal(resetComboActive(false, true, true), false);
    assert.equal(resetComboActive(true, false, true), false);
    assert.equal(resetComboActive(true, true, false), false);

    const localOpts = diagnosticOptions(
      { hostname: 'localhost', search: '?debug=1&kntrace=1&desync=deep&knperf=light' },
      (k) => (k === 'kn-rb-probe' ? '1' : null),
    );
    assert.equal(localOpts.local, true);
    assert.equal(localOpts.devBuild, true);
    assert.equal(localOpts.interactive, true);
    assert.equal(localOpts.deep, true);
    assert.equal(localOpts.light, true);
    assert.equal(localOpts.rollbackProbe, true);

    const prodOpts = diagnosticOptions(
      { hostname: 'kaillera-next.thesuperhuman.us', search: '?debug=1&kntrace=1&desync=deep&knperf=light' },
      () => '1',
    );
    assert.equal(prodOpts.local, false);
    assert.equal(prodOpts.devBuild, false);
    assert.equal(prodOpts.trace, false);
    assert.equal(prodOpts.rollbackProbe, false);
    assert.equal(prodOpts.light, true);
    assert.equal(prodOpts.deep, false);
  });

  it('enforces capture opt-out and host OG preview eligibility rules', () => {
    assert.equal(urlForcesCaptureOff('?screenshots=off'), true);
    assert.equal(urlForcesCaptureOff('?knperf=light'), true);
    assert.equal(urlForcesCaptureOff('?room=abc'), false);
    assert.equal(captureEnabledFrom(null), true);
    assert.equal(captureEnabledFrom('on'), true);
    assert.equal(captureEnabledFrom('off'), false);
    assert.equal(captureButtonText(true, false), 'Diagnostic images: On');
    assert.equal(captureButtonText(false, true), 'Diagnostic images: Off (URL override)');
    assert.equal(captureStatusText(false), '');
    assert.match(captureStatusText(true), /screenshots=off/);

    assert.equal(shouldUploadOgPreview({ isHost: true, listed: true, hasPassword: false, captureAllowed: true }), true);
    assert.equal(
      shouldUploadOgPreview({ isHost: false, listed: true, hasPassword: false, captureAllowed: true }),
      false,
    );
    assert.equal(
      shouldUploadOgPreview({ isHost: true, listed: false, hasPassword: false, captureAllowed: true }),
      false,
    );
    assert.equal(shouldUploadOgPreview({ isHost: true, listed: true, hasPassword: true, captureAllowed: true }), false);
    assert.equal(
      shouldUploadOgPreview({ isHost: true, listed: true, hasPassword: false, captureAllowed: false }),
      false,
    );
  });

  it('hashes pixel stride, flags solid-pale freeze frames, computes 4:3 crop, audio transitions, and log dumps', () => {
    const a = solidRgba(215, 225, 190, 32);
    const b = solidRgba(40, 80, 180, 32);
    assert.notEqual(hashPixels(a), hashPixels(b));

    const emptyHealth = measureCanvasHealth(new Uint8ClampedArray(0));
    assert.equal(emptyHealth.solidPale, false);
    assert.equal(emptyHealth.brightness, 0);

    const paleHealth = measureCanvasHealth(a);
    assert.equal(paleHealth.solidPale, true);
    assert.equal(measureCanvasHealth(b).solidPale, false);

    assert.deepEqual(screenshotCrop(0, 480), { sx: 0, sy: 0, sw: 0, sh: 0 });
    assert.deepEqual(screenshotCrop(1280, 720), { sx: 160, sy: 0, sw: 960, sh: 720 });
    assert.deepEqual(screenshotCrop(480, 720), { sx: 0, sy: 180, sw: 480, sh: 360 });
    assert.deepEqual(screenshotCrop(640, 480), { sx: 0, sy: 0, sw: 640, sh: 480 });

    assert.equal(audioTransition('running', 'running'), null);
    assert.equal(audioTransition('running', 'suspended'), 'stall');
    assert.equal(audioTransition('suspended', 'running'), 'resume');
    assert.equal(audioTransition('', 'running'), null);

    const dump = buildLogDumpText(
      { roomId: 'RM01', matchId: 'm-1', slot: 0, frame: 120 },
      ['boot ok'],
      [{ t: 12.34, type: 'focus', detail: 'blur' }],
    );
    assert.match(dump, /room=RM01 match=m-1 slot=0 frame=120/);
    assert.match(dump, /boot ok/);
    assert.match(dump, /12\.3 \[focus\] blur/);
  });
});
