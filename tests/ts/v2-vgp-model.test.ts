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
  toOffsetPx,
  toOffsetStep,
  toScaleToken,
  VGP_GROUP_IDS,
  VGP_LAYOUT_STORAGE_KEY,
  VGP_MAX_OFFSET_PX,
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
      offsetMaxPx: VGP_MAX_OFFSET_PX,
      portrait: { ab: { x: 99, y: -99, scale: 5 }, stick: { x: null, y: 'bad', scale: 0.1 } },
      stickSensitivity: 9,
    }),
  );
  const recovered = loadVgpLayout(storage);
  assert.equal(recovered.offsetMaxPx, VGP_MAX_OFFSET_PX);
  assert.equal(recovered.portrait.ab.x, 1);
  assert.equal(recovered.portrait.ab.y, -1);
  assert.equal(recovered.portrait.ab.scale, 1.35);
  assert.equal(recovered.portrait.stick.x, 0);
  assert.equal(recovered.portrait.stick.scale, 0.75);
  assert.equal(recovered.stickSensitivity, 1.5);

  // Legacy layouts saved before offsetMaxPx (100px max range) migrate cleanly into the 500px range
  // without re-scaling once saved with offsetMaxPx: 500.
  storage.data.set(
    VGP_LAYOUT_STORAGE_KEY,
    JSON.stringify({
      version: 2,
      portrait: { ab: { x: 1, y: -0.5, scale: 1.2 } },
      landscape: { dpad: { x: -0.75, y: 0.25, scale: 0.9 } },
      stickSensitivity: 1.15,
      stickDeadzone: 0.15,
    }),
  );
  const migrated = loadVgpLayout(storage);
  assert.equal(migrated.offsetMaxPx, VGP_MAX_OFFSET_PX);
  assert.equal(migrated.portrait.ab.x, 0.2);
  assert.equal(toOffsetPx(migrated.portrait.ab.x), 100);
  assert.equal(migrated.portrait.ab.y, -0.1);
  assert.equal(toOffsetPx(migrated.portrait.ab.y), -50);
  assert.equal(migrated.portrait.ab.scale, 1.2);
  assert.equal(migrated.landscape.dpad.x, -0.15);
  assert.equal(toOffsetPx(migrated.landscape.dpad.x), -75);
  assert.equal(migrated.landscape.dpad.y, 0.05);
  assert.equal(toOffsetPx(migrated.landscape.dpad.y), 25);
  assert.equal(migrated.stickSensitivity, 1.15);
  assert.equal(migrated.stickDeadzone, 0.15);

  assert.equal(saveVgpLayout(storage, migrated), true);
  const reloadedAfterSave = loadVgpLayout(storage);
  assert.deepEqual(reloadedAfterSave, migrated);
  assert.equal(toOffsetPx(reloadedAfterSave.portrait.ab.x), 100);

  storage.throwOnGet = true;
  assert.deepEqual(loadVgpLayout(storage), createDefaultVgpLayout());
  storage.throwOnSet = true;
  assert.equal(saveVgpLayout(storage, modified), false);

  assert.equal(VGP_MAX_OFFSET_PX, 500);
  assert.equal(toOffsetStep(0.37), 1);
  assert.equal(toOffsetStep(-2), -4);
  assert.equal(toOffsetPx(0.1), 50);
  assert.equal(toOffsetPx(-0.002), -1);
  assert.equal(toOffsetPx(2), 500);
  assert.equal(toOffsetPx(-2), -500);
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

test('vgp-model cycleGroup steps sequentially through VGP_GROUP_IDS and wraps around', () => {
  const model = new VgpModel({ hasCoarsePointer: true, maxTouchPoints: 5 });
  assert.equal(model.getSnapshot().design.selectedGroup, null);
  assert.equal(model.cycleGroup(1), VGP_GROUP_IDS[0]);
  const visited: string[] = [model.getSnapshot().design.selectedGroup!];
  for (let i = 0; i < VGP_GROUP_IDS.length; i += 1) {
    visited.push(model.cycleGroup(1));
  }
  assert.deepEqual(visited, [...VGP_GROUP_IDS, VGP_GROUP_IDS[0]]);
  assert.equal(model.cycleGroup(-1), VGP_GROUP_IDS[VGP_GROUP_IDS.length - 1]);
});

test('vgp-model and vgp-layout-codec satisfy CSP, hygiene, and 500-LOC invariants', () => {
  for (const relPath of ['web/ui/virtual-gamepad/vgp-model.ts', 'web/ui/virtual-gamepad/vgp-layout-codec.ts']) {
    const content = readFileSync(resolve(ROOT, relPath), 'utf8');
    assert.ok(content.split('\n').length <= 500, `${relPath} must be <= 500 LOC`);
    assert.equal(/\bwindow\.[A-Za-z_$]/.test(content), false);
    assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(content), false);
    assert.equal(/\.style\b|style\s*=/.test(content), false);
    assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(content), false);
    assert.equal(/\bsetTimeout\s*\(/.test(content), false);
  }
});
