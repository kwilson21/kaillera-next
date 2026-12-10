import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createDefaultVgpLayout,
  loadVgpLayout,
  saveVgpLayout,
  shouldShowVgp,
  toOffsetStep,
  toScaleToken,
  VGP_LAYOUT_STORAGE_KEY,
  VgpModel,
  type StorageLike,
} from '../../web/ui/virtual-gamepad/vgp-model.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  throwOnGet = false;
  throwOnSet = false;

  getItem(key: string): string | null {
    if (this.throwOnGet) throw new Error('storage read blocked');
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.throwOnSet) throw new Error('QuotaExceededError');
    this.data.set(key, value);
  }
}

test('vgp-model handles layout persistence, corrupted storage recovery, and touch visibility heuristics', () => {
  const storage = new MemoryStorage();
  const base = createDefaultVgpLayout();
  const modified = {
    ...base,
    portrait: { ...base.portrait, ab: { x: 0.4, y: -0.3, scale: 1.2 } },
  };
  assert.equal(saveVgpLayout(storage, modified), true);
  assert.deepEqual(loadVgpLayout(storage), modified);

  // Corrupted JSON, wrong version, and non-finite/out-of-range values recover gracefully.
  storage.data.set(VGP_LAYOUT_STORAGE_KEY, '{bad-json');
  assert.deepEqual(loadVgpLayout(storage), createDefaultVgpLayout());

  storage.data.set(
    VGP_LAYOUT_STORAGE_KEY,
    JSON.stringify({
      version: 2,
      portrait: { ab: { x: 99, y: -99, scale: 5 }, stick: { x: null, y: 'bad', scale: 0.1 } },
      stickSensitivity: 9,
    }),
  );
  const recovered = loadVgpLayout(storage);
  assert.equal(recovered.portrait.ab.x, 1);
  assert.equal(recovered.portrait.ab.y, -1);
  assert.equal(recovered.portrait.ab.scale, 1.35);
  assert.equal(recovered.portrait.stick.x, 0);
  assert.equal(recovered.portrait.stick.scale, 0.75);
  assert.equal(recovered.stickSensitivity, 1.5);

  storage.throwOnGet = true;
  assert.deepEqual(loadVgpLayout(storage), createDefaultVgpLayout());
  storage.throwOnSet = true;
  assert.equal(saveVgpLayout(storage, modified), false);

  assert.equal(toOffsetStep(0.37), 1);
  assert.equal(toOffsetStep(-2), -4);
  assert.equal(toScaleToken(1.18), '1.2');

  assert.equal(
    shouldShowVgp({
      mode: 'show',
      isSpectator: true,
      physicalGamepadConnected: false,
      hasCoarsePointer: true,
      maxTouchPoints: 5,
      designModeActive: false,
    }),
    false,
  );
  assert.equal(
    shouldShowVgp({
      mode: 'auto',
      isSpectator: false,
      physicalGamepadConnected: true,
      hasCoarsePointer: true,
      maxTouchPoints: 5,
      designModeActive: false,
    }),
    false,
  );
  assert.equal(
    shouldShowVgp({
      mode: 'auto',
      isSpectator: false,
      physicalGamepadConnected: false,
      hasCoarsePointer: true,
      maxTouchPoints: 0,
      designModeActive: false,
    }),
    true,
  );
  assert.equal(
    shouldShowVgp({
      mode: 'hide',
      isSpectator: false,
      physicalGamepadConnected: false,
      hasCoarsePointer: true,
      maxTouchPoints: 5,
      designModeActive: true,
    }),
    true,
  );
});

test('vgp-model rolls back unsaved Design Mode edits when transitioning to spectator', () => {
  const storage = new MemoryStorage();
  const model = new VgpModel({ storage, hasCoarsePointer: true, maxTouchPoints: 5 });

  model.enterDesignMode('portrait');
  model.updateGroupLayout('portrait', 'ab', { x: 0.75, y: -0.5, scale: 1.2 });
  model.updateGroupLayout('landscape', 'dpad', { x: -0.5, scale: 0.85 });
  assert.equal(model.getSnapshot().layout.portrait.ab.x, 0.75);

  // Repeated enterDesignMode() while active preserves the original rollback snapshot and dirty flag.
  model.enterDesignMode('landscape');
  assert.equal(model.getSnapshot().design.orientation, 'landscape');
  assert.equal(model.getSnapshot().design.dirty, true);
  model.exitDesignMode(false);
  assert.deepEqual(model.getSnapshot().layout, createDefaultVgpLayout());
  assert.deepEqual(loadVgpLayout(storage), createDefaultVgpLayout());

  model.enterDesignMode('portrait');
  model.updateGroupLayout('portrait', 'ab', { x: 0.75, y: -0.5, scale: 1.2 });
  model.setSpectator(true);
  const snap = model.getSnapshot();
  assert.equal(snap.design.active, false);
  assert.deepEqual(snap.layout, createDefaultVgpLayout());
  assert.deepEqual(loadVgpLayout(storage), createDefaultVgpLayout());
});

test('vgp-model satisfies CSP, hygiene, and 500-LOC invariants', () => {
  const content = readFileSync(resolve(ROOT, 'web/ui/virtual-gamepad/vgp-model.ts'), 'utf8');
  assert.ok(content.split('\n').length <= 500, 'vgp-model.ts must be <= 500 LOC');
  assert.equal(/\bwindow\.[A-Za-z_$]/.test(content), false);
  assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(content), false);
  assert.equal(/\.style\b|style\s*=/.test(content), false);
  assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(content), false);
  assert.equal(/\bsetTimeout\s*\(/.test(content), false);
});
