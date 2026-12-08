import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampHostDelayFrames,
  DEFAULT_HOST_SETTINGS,
  deriveHostControlsView,
  gameModeToHostMode,
  HOST_SETTINGS_STORAGE_KEY,
  hostModeToGameMode,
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
  assert.deepEqual(
    [0, 99, '7.9', 'nope', Number.NaN].map((v) => clampHostDelayFrames(v)),
    [1, 12, 7, 2, 2],
  );
  assert.deepEqual(
    [
      hostModeToGameMode('classic'),
      hostModeToGameMode('streaming'),
      hostModeToGameMode('nope', 'lockstep'),
      gameModeToHostMode('lockstep'),
    ],
    ['lockstep', 'streaming', 'lockstep', 'classic'],
  );
  assert.deepEqual(
    normalizeHostSettings({ mode: 'bogus', resync: 'unknown', earlyVideo: true, delayAuto: false, delayFrames: 42 }),
    { ...DEFAULT_HOST_SETTINGS, earlyVideo: true, delayAuto: false, delayFrames: 12 },
  );

  const throwingStorage: StorageLike = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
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

  const vis = () => [classicHint.hidden, rollbackOpts.hidden, delayPicker.hidden];
  try {
    assert.deepEqual(dispatches, [{ type: 'SET_MODE', mode: 'classic' }]);
    assert.deepEqual(
      [modeSelect.value, optListed.checked, optResync.value, delaySelect.value, delaySelect.disabled],
      ['classic', true, 'manual', '6', false],
    );
    assert.deepEqual(vis(), [false, true, false]);
    assert.equal(delayEffective.textContent, 'Fixed (6f)');
    assert.equal(modeSelect.attrs.get('aria-describedby'), PLAY_IDS.classicModeHint);

    modeSelect.value = 'streaming';
    modeSelect.emitChange();
    assert.deepEqual(vis(), [true, true, true]);
    assert.deepEqual([delayEffective.textContent, changes.at(-1)?.mode], ['', 'streaming']);

    modeSelect.value = 'rollback';
    modeSelect.emitChange();
    delayAuto.checked = true;
    delayAuto.emitChange();
    optEarlyVideo.checked = true;
    optEarlyVideo.emitChange();
    assert.deepEqual(vis(), [true, false, false]);
    assert.deepEqual([delaySelect.disabled, delayEffective.textContent], [true, 'Auto (2f)']);
    assert.deepEqual([loadHostSettings(storage).mode, loadHostSettings(storage).earlyVideo], ['rollback', true]);

    shellState = { ...shellState, role: 'guest' };
    binder.syncVisibility(false);
    assert.deepEqual(vis(), [true, true, true]);

    binder.syncVisibility(true, 'streaming', true);
    assert.equal(modeSelect.value, 'streaming');
    assert.equal(binder.getSettings().mode, 'streaming');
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
