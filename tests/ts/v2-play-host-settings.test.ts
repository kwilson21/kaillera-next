import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampHostDelayFrames,
  DEFAULT_HOST_SETTINGS,
  deriveHostControlsView,
  HOST_SETTINGS_STORAGE_KEY,
  loadHostSettings,
  normalizeHostSettings,
  saveHostSettings,
  type HostSettings,
  type StorageLike,
} from '../../web/play/host-settings.ts';
import { bindHostSettingsDom } from '../../web/play/host-settings-binder.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { initShellState, type ShellEvent, type ShellState } from '../../web/play/shell-machine.ts';

class FakeEl {
  hidden = false;
  textContent = '';
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Set<() => void>>();
  readonly classList = { toggle: () => false };
  addEventListener(type: string, fn: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  emitChange(): void {
    for (const fn of this.listeners.get('change') ?? []) fn();
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
}
class FakeInput extends FakeEl {
  checked = false;
}
class FakeSelect extends FakeEl {
  value = '';
  disabled = false;
}

function createMemoryStorage(initial?: string): StorageLike {
  const store = new Map<string, string>(initial === undefined ? [] : [[HOST_SETTINGS_STORAGE_KEY, initial]]);
  return { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) };
}

test('host-settings model validates defaults, clamps 1..12 delays, handles storage errors, and derives views', () => {
  assert.deepEqual(loadHostSettings(null), DEFAULT_HOST_SETTINGS);
  assert.deepEqual(loadHostSettings(createMemoryStorage('{not-json')), DEFAULT_HOST_SETTINGS);
  assert.deepEqual(normalizeHostSettings(['bad']), DEFAULT_HOST_SETTINGS);
  assert.equal(clampHostDelayFrames(0), 1);
  assert.equal(clampHostDelayFrames(99), 12);
  assert.equal(clampHostDelayFrames('7.9'), 7);
  assert.equal(clampHostDelayFrames('nope'), 2);
  assert.equal(clampHostDelayFrames(Number.NaN), 2);
  assert.deepEqual(
    normalizeHostSettings({ mode: 'bogus', resync: 'unknown', earlyVideo: true, delayAuto: false, delayFrames: 42 }),
    { ...DEFAULT_HOST_SETTINGS, earlyVideo: true, delayAuto: false, delayFrames: 12 },
  );

  const throwErr = (): never => {
    throw new Error('blocked');
  };
  const throwingStorage: StorageLike = { getItem: throwErr, setItem: throwErr };
  assert.deepEqual(loadHostSettings(throwingStorage), DEFAULT_HOST_SETTINGS);
  assert.equal(saveHostSettings(throwingStorage, DEFAULT_HOST_SETTINGS), false);

  assert.deepEqual(deriveHostControlsView(DEFAULT_HOST_SETTINGS), {
    delaySelectDisabled: true,
    showClassicHint: false,
    showRollbackOptions: true,
    showDelayPicker: true,
    effectiveDelayText: 'Auto (2f)',
  });
  assert.deepEqual(
    deriveHostControlsView({ ...DEFAULT_HOST_SETTINGS, mode: 'classic', delayAuto: false, delayFrames: 6 }),
    {
      delaySelectDisabled: false,
      showClassicHint: true,
      showRollbackOptions: false,
      showDelayPicker: true,
      effectiveDelayText: 'Fixed (6f)',
    },
  );
  assert.deepEqual(deriveHostControlsView({ ...DEFAULT_HOST_SETTINGS, mode: 'streaming' }), {
    delaySelectDisabled: true,
    showClassicHint: false,
    showRollbackOptions: false,
    showDelayPicker: false,
    effectiveDelayText: '',
  });
});

test('bindHostSettingsDom syncs storage, setShown visibility, SET_MODE dispatch, and cleans up on dispose', () => {
  const prevInput = globalThis.HTMLInputElement;
  const prevSelect = globalThis.HTMLSelectElement;
  Reflect.set(globalThis, 'HTMLInputElement', FakeInput);
  Reflect.set(globalThis, 'HTMLSelectElement', FakeSelect);

  const byId = new Map<string, FakeEl>();
  const reg = <T extends FakeEl>(id: string, el: T): T => (byId.set(id, el), el);
  reg(PLAY_IDS.hostControls, new FakeEl());
  const modeSelect = reg(PLAY_IDS.modeSelect, new FakeSelect());
  const optListed = reg(PLAY_IDS.optListed, new FakeInput());
  const optResync = reg(PLAY_IDS.optResync, new FakeSelect());
  const optEarlyVideo = reg(PLAY_IDS.optEarlyVideo, new FakeInput());
  const delayAuto = reg(PLAY_IDS.delayAuto, new FakeInput());
  const delaySelect = reg(PLAY_IDS.delaySelect, new FakeSelect());
  const delayEffective = reg(PLAY_IDS.delayEffective, new FakeEl());
  reg(PLAY_IDS.optSfuOnly, new FakeInput());
  const classicHint = reg(PLAY_IDS.classicModeHint, new FakeEl());
  const rollbackOpts = reg(PLAY_IDS.rollbackOptions, new FakeEl());
  const delayPicker = reg(PLAY_IDS.delayPicker, new FakeEl());
  // SAFETY: bare Document stub supplying getElementById for host-settings-binder unit tests.
  const doc = Object.assign(Object.create(null) satisfies object as Document, {
    getElementById: (id: string) => byId.get(id) ?? null,
  });
  const storage = createMemoryStorage(
    JSON.stringify({ mode: 'classic', listed: true, resync: 'manual', delayAuto: false, delayFrames: 6 }),
  );
  const dispatches: ShellEvent[] = [];
  const changes: HostSettings[] = [];
  let shellState: ShellState = { ...initShellState(), role: 'host' };

  const binder = bindHostSettingsDom({
    doc,
    storage,
    shellBinder: { getState: () => shellState, dispatch: (ev) => (dispatches.push(ev), shellState) },
    onChange: (next) => changes.push(next),
  });

  try {
    assert.deepEqual(dispatches, [{ type: 'SET_MODE', mode: 'classic' }]);
    assert.equal(modeSelect.value, 'classic');
    assert.equal(optListed.checked, true);
    assert.equal(optResync.value, 'manual');
    assert.equal(delaySelect.value, '6');
    assert.equal(delaySelect.disabled, false);
    assert.equal(classicHint.hidden, false);
    assert.equal(rollbackOpts.hidden, true);
    assert.equal(delayPicker.hidden, false);
    assert.equal(delayEffective.textContent, 'Fixed (6f)');
    assert.equal(modeSelect.attrs.get('aria-describedby'), PLAY_IDS.classicModeHint);

    modeSelect.value = 'streaming';
    modeSelect.emitChange();
    assert.equal(classicHint.hidden, true);
    assert.equal(rollbackOpts.hidden, true);
    assert.equal(delayPicker.hidden, true);
    assert.equal(delayEffective.textContent, '');
    assert.equal(changes.at(-1)?.mode, 'streaming');

    modeSelect.value = 'rollback';
    modeSelect.emitChange();
    delayAuto.checked = true;
    delayAuto.emitChange();
    optEarlyVideo.checked = true;
    optEarlyVideo.emitChange();
    assert.equal(rollbackOpts.hidden, false);
    assert.equal(delayPicker.hidden, false);
    assert.equal(delaySelect.disabled, true);
    assert.equal(delayEffective.textContent, 'Auto (2f)');
    assert.equal(loadHostSettings(storage).mode, 'rollback');
    assert.equal(loadHostSettings(storage).earlyVideo, true);

    shellState = { ...shellState, role: 'guest' };
    binder.syncVisibility(false);
    assert.equal(classicHint.hidden, true);
    assert.equal(rollbackOpts.hidden, true);
    assert.equal(delayPicker.hidden, true);
  } finally {
    binder.dispose();
    if (prevInput === undefined) Reflect.deleteProperty(globalThis, 'HTMLInputElement');
    else globalThis.HTMLInputElement = prevInput;
    if (prevSelect === undefined) Reflect.deleteProperty(globalThis, 'HTMLSelectElement');
    else globalThis.HTMLSelectElement = prevSelect;
    for (const el of byId.values()) assert.equal(el.listeners.get('change')?.size ?? 0, 0);
  }
});
