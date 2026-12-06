import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  evaluateBrowserSupport,
  REQUIRED_CAPABILITIES,
  type BrowserCapabilities,
  type RequiredCapabilityKey,
} from '../../web/play/browser-support.ts';

function allEnabled(): BrowserCapabilities {
  return {
    rtcPeerConnection: true,
    webAssembly: true,
    crossOriginIsolated: true,
    sharedArrayBuffer: true,
    offscreenCanvasWebgl2: true,
  };
}

test('evaluateBrowserSupport satisfies closed-world capability properties over all 2^N combinations', () => {
  const keys = REQUIRED_CAPABILITIES.map((c) => c.key);
  assert.equal(keys.length, 5);
  assert.equal(new Set(keys).size, keys.length);

  const total = 1 << keys.length;
  for (let mask = 0; mask < total; mask += 1) {
    const caps: Record<RequiredCapabilityKey, boolean> = {
      rtcPeerConnection: Boolean(mask & (1 << 0)),
      webAssembly: Boolean(mask & (1 << 1)),
      crossOriginIsolated: Boolean(mask & (1 << 2)),
      sharedArrayBuffer: Boolean(mask & (1 << 3)),
      offscreenCanvasWebgl2: Boolean(mask & (1 << 4)),
    };
    const verdict = evaluateBrowserSupport(caps);

    const expectedMissing: RequiredCapabilityKey[] = [];
    for (const spec of REQUIRED_CAPABILITIES) {
      if (!caps[spec.key]) expectedMissing.push(spec.key);
    }

    assert.equal(verdict.supported, expectedMissing.length === 0, `mask=${mask}`);
    assert.deepEqual(verdict.missing, expectedMissing);
    assert.deepEqual(
      verdict.reasons.map((r) => r.key),
      expectedMissing,
    );
    assert.equal(verdict.canWatchInstead, caps.rtcPeerConnection);

    if (expectedMissing.length === 0) {
      assert.equal(verdict.detail, '');
    } else if (expectedMissing.length === 1) {
      assert.match(verdict.detail, /^This browser can't run the game\. It needs .+\.$/);
    } else {
      assert.match(verdict.detail, /^This browser can't run the game\. It's missing: .+; .+\.$/);
    }
  }
});

test('dropping any single required capability fails support with that capability in reasons', () => {
  assert.equal(evaluateBrowserSupport(allEnabled()).supported, true);

  for (const spec of REQUIRED_CAPABILITIES) {
    const caps = { ...allEnabled(), [spec.key]: false };
    const verdict = evaluateBrowserSupport(caps);
    assert.equal(verdict.supported, false);
    assert.deepEqual(verdict.missing, [spec.key]);
    assert.equal(verdict.reasons[0]?.label, spec.label);
  }
});

test('browser-support.ts probes nothing (zero window/navigator/document/globalThis)', () => {
  const raw = readFileSync(new URL('../../web/play/browser-support.ts', import.meta.url), 'utf8');
  const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  assert.doesNotMatch(code, /web\/src\//);
  assert.doesNotMatch(code, /\b(document|window|navigator|globalThis|self)\b/);
});
