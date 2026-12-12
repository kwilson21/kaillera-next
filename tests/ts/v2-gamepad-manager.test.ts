import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  analogScale,
  axisSign,
  digitalSnap,
  gamepadDisplayName,
  n64StickMax,
  normalizeAxis,
  type AxisName,
  type AxisProfile,
} from '../../web/input/gamepad-axes.ts';
import {
  createGamepadManager,
  createSafeGamepadStorage,
  mergeGamepadInput,
  publishGamepadToSab,
  type PadReading,
} from '../../web/input/gamepad-manager.ts';
import {
  decodeGamepadProfile,
  decodeGamepadProfileJson,
  type StorageBackingLike,
} from '../../web/input/gamepad-profile.ts';
import { createInputSab, InputSabReader, InputSabWriter } from '../../web/input/input-sab.ts';
import { lcg } from './load-shared.ts';

test('v2 gamepad-axes calibration, deadzone math, and profile validation match prod parity', () => {
  assert.equal(n64StickMax(66), 83);
  assert.equal(n64StickMax(100), 127);
  assert.equal(analogScale(0.1, 0.15, 66, 1), 0);
  assert.equal(analogScale(1, 0.15, 66, 1), 83);
  assert.equal(analogScale(-1, 0.15, 100, 1.5), -127);
  assert.equal(analogScale(Number.NaN, 0.15, 66, 1), 0);
  assert.equal(digitalSnap(0.14, 0.15, 66), 0);
  assert.equal(digitalSnap(0.15, 0.15, 66), 83);

  const pro2: AxisProfile = {
    axes: { stickX: { index: 0, bits: [16, 17] }, stickY: { index: 1, bits: [19, 18] } },
    axisButtons: { 3: { pos: 1 << 21, neg: 1 << 20 }, 5: { pos: 1 << 23, neg: 1 << 22 } },
  };
  const names: AxisName[] = ['lx', 'ly', 'cx', 'cy'];
  assert.deepEqual(
    names.map((n) => axisSign(pro2, n)),
    [1, -1, 1, -1],
  );
  assert.equal(normalizeAxis(0.5, 0.1, 1, 0.8), 0.5);
  assert.equal(
    gamepadDisplayName('Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)'),
    'Xbox Wireless Controller',
  );

  assert.deepEqual(decodeGamepadProfileJson(JSON.stringify({ buttons: { 0: 1 }, rumble: true })), {
    buttons: { 0: 1 },
  });
  assert.equal(decodeGamepadProfile({ buttons: { '-1': 1 } }), null);
  assert.equal(decodeGamepadProfile({ buttons: {}, axisRange: 0 }), null);
  assert.equal(decodeGamepadProfileJson('{not-json'), null);
});

test('v2 GamepadManager matches golden SHA-256 reads and handles SAB publishing', () => {
  const PAD_IDS = [
    'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)',
    'Switch 2 Pro Controller (Vendor: 057e Product: 2069)',
    '0079-0006-Generic USB Joystick',
  ];
  const pads: (PadReading | null)[] = [];
  const store = new Map<string, string>();
  let clock = 0;
  const manager = createGamepadManager({
    getGamepads: () => pads,
    storage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => void store.set(k, v),
      removeItem: (k) => void store.delete(k),
    },
    getRomHash: () => null,
    now: () => (clock += 2000),
    listen: () => {},
    unlisten: () => {},
    every: () => () => {},
    warn: () => {},
  });
  const poll = () => {
    manager.start({ playerSlot: 0 });
    manager.stop();
  };
  const next = lcg(64);
  const axis = (): number => {
    const r = next() % 10;
    if (r === 0) return 0;
    if (r === 1) return next() % 2 === 0 ? 1 : -1;
    return r < 6 ? ((next() % 600) - 300) / 1000 : ((next() % 2001) - 1000) / 1000;
  };
  const seen: string[] = [];
  const show = (v: number): string => (Object.is(v, -0) ? '-0' : String(v));
  for (let round = 0; round < 60; round += 1) {
    const id = PAD_IDS[round % PAD_IDS.length]!;
    pads[0] = null;
    poll();
    store.clear();
    if (round % 4 === 1) {
      manager.saveGamepadProfile(id, {
        buttons: { 0: 1, 1: 2, 2: 1 << 20, 3: 1 << 23 },
        axes: { stickX: { index: 0, bits: [17, 16] }, stickY: { index: 1, bits: [19, 18] } },
        axisButtons: { 2: { pos: 1 << 20, neg: 1 << 21 }, 3: { pos: 1 << 23, neg: 1 << 22 } },
        axisRange: 0.9,
        deadzone: 0.15,
      });
    }
    if (round % 3 !== 0) manager.setSetting('kn-analog-range', [33, 100, 50][Math.floor(round / 3) % 3]!);
    if (round % 5 === 2) manager.setSetting('kn-analog-sensitivity', [0.5, 1.5, 2][round % 3]!);
    if (round % 7 === 3) manager.setSetting('kn-deadzone-lx', 0.3);
    const rest = Array.from({ length: 6 }, () => ((next() % 200) - 100) / 1000);
    const pad = {
      id,
      mapping: id.includes('STANDARD') ? 'standard' : '',
      buttons: Array.from({ length: 21 }, () => ({ pressed: false })),
      axes: rest,
    };
    pads[0] = pad;
    poll();
    poll();
    seen.push(manager.displayName(id));
    for (let n = 0; n < 150; n += 1) {
      pad.axes = Array.from({ length: 6 }, axis);
      for (const b of pad.buttons) b.pressed = next() % 9 === 0;
      const input = manager.readGamepad(0);
      assert.ok(input);
      seen.push([input.buttons, input.lx, input.ly, input.cx, input.cy].map(show).join(','));
    }
  }
  assert.equal(seen.length, 9060);
  assert.equal(
    createHash('sha256').update(seen.join('\n')).digest('hex'),
    'a3725c03ac3c382bf4a7c261f577bb8352f9ea522670a0693c45d5e579ada910',
  );

  const sab = createInputSab();
  const writer = new InputSabWriter(sab);
  const reader = new InputSabReader(sab);
  const merged = mergeGamepadInput(
    { buttons: 1 << 3, lx: 83, ly: 0, cx: 0, cy: 0 },
    { buttons: 1 << 0, lx: -40, ly: 20, cx: 0, cy: 0 },
  );
  assert.deepEqual(merged, { buttons: (1 << 3) | (1 << 0), lx: -40, ly: 20, cx: 0, cy: 0 });
  publishGamepadToSab(writer, merged);
  assert.deepEqual(reader.consumeForward(), merged);

  // Explicit CL (bit 20 -> +cx), CR (bit 21 -> -cx), right-stick polarity, and n64StickMax(range) checks
  const p = {
    id: PAD_IDS[0]!,
    mapping: 'standard',
    buttons: Array.from({ length: 18 }, () => ({ pressed: false })),
    axes: [0, 0, 0, 0],
  };
  pads[0] = p;
  store.clear();
  manager.saveGamepadProfile(p.id, {
    buttons: { 4: 1 << 20, 5: 1 << 21 },
    axes: { stickX: { index: 0, bits: [16, 17] }, stickY: { index: 1, bits: [18, 19] } },
    axisButtons: { 2: { pos: 1 << 21, neg: 1 << 20 }, 3: { pos: 1 << 22, neg: 1 << 23 } },
  });
  poll();
  const defMax = n64StickMax(manager.getCurrentSettings().range);
  for (const [ax2, b4, b5, exp] of [
    [1, false, false, -defMax],
    [-1, false, false, defMax],
    [0, true, false, defMax],
    [0, true, true, 0],
    [0, false, true, -defMax],
  ] as const) {
    p.axes[2] = ax2;
    p.buttons[4] = { pressed: b4 };
    p.buttons[5] = { pressed: b5 };
    assert.equal(manager.readGamepad(0)?.cx, exp);
  }
  manager.setSetting('kn-analog-range', 100);
  assert.equal(manager.readGamepad(0)?.cx, -n64StickMax(100));
});

test('createSafeGamepadStorage overrides stale backing values when setItem/removeItem throw', () => {
  const staleBackingData = new Map<string, string>([
    ['k1', 'stale-old'],
    ['k2', 'stale-existing'],
  ]);
  const flakyBacking: StorageBackingLike = {
    getItem: (k) => staleBackingData.get(k) ?? null,
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {
      throw new Error('SecurityError');
    },
  };
  const safeStore = createSafeGamepadStorage(flakyBacking);

  // Initial read still sees backing value before any failed write
  assert.equal(safeStore.getItem('k1'), 'stale-old');

  // Failed setItem must override stale backing on subsequent reads
  safeStore.setItem('k1', 'updated-in-memory');
  assert.equal(safeStore.getItem('k1'), 'updated-in-memory');

  // Failed removeItem must tombstone stale backing so subsequent getItem returns null
  safeStore.removeItem('k2');
  assert.equal(safeStore.getItem('k2'), null);

  // Null storage falls back cleanly in memory
  const memOnly = createSafeGamepadStorage(null);
  memOnly.setItem('a', '1');
  assert.equal(memOnly.getItem('a'), '1');
  memOnly.removeItem('a');
  assert.equal(memOnly.getItem('a'), null);
});
