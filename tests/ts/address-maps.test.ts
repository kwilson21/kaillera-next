import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { KNCore } from '../../web/src/index.ts';
import {
  ADDRESS_MAP_ORDER,
  addressMapFor,
  addressMapProblem,
  packAddressMap,
  ROM_ADDRESSES,
} from '../../web/src/address-maps.ts';

const SSB64_US = 'S15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';
const root = new URL('../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

test('the pack order is the registry enum, entry for entry', () => {
  const header = read('build/kn_rollback/kn_hash_registry.h');
  const body = /enum \{\s*KN_MAP_STOCKS_BASE = 0,([\s\S]*?)KN_MAP_COUNT/.exec(header);
  assert.ok(body, 'KN_MAP_* enum not found in kn_hash_registry.h');
  const names = ['KN_MAP_STOCKS_BASE', ...[...(body[1] ?? '').matchAll(/KN_MAP_\w+/g)].map((m) => m[0])];
  const asEnum = (key: string) =>
    `KN_MAP_${key
      .replace(/([a-z])([A-Z])/g, '$1_$2')
      .toUpperCase()
      .replace('CSS_CHAR_ID', 'CSS_OFF_CHAR_ID')
      .replace('CSS_CURSOR_STATE', 'CSS_OFF_CURSOR_STATE')
      .replace('CSS_SELECTED_FLAG', 'CSS_OFF_SELECTED_FLAG')}`;
  assert.deepEqual(ADDRESS_MAP_ORDER.map(asEnum), names);
});

test("SSB64 US's map is the registry's built-in one", () => {
  // tests/hash-golden/test_hash_registry.py holds the same list and checks
  // it against the compiled registry and a RAM dump.
  const golden = read('tests/hash-golden/test_hash_registry.py');
  const list = /SSB64_MAP = \[([^\]]+)\]/.exec(golden);
  assert.ok(list, 'SSB64_MAP not found in the golden test');
  const builtIn = (list[1] ?? '').split(',').map((n) => Number(n.trim()));
  assert.deepEqual(addressMapFor(SSB64_US)?.values, builtIn);
  assert.equal(addressMapFor(SSB64_US)?.name, 'ssb64-us');
  assert.deepEqual(addressMapFor(SSB64_US)?.scenes, { characterSelect: 16, stageSelect: 21, battle: 22 });
});

test('a ROM with no map gets none', () => {
  assert.equal(addressMapFor('S0000000000000000000000000000000000000000000000000000000000000000'), null);
  assert.equal(addressMapFor(null), null);
  assert.equal(addressMapFor(undefined), null);
  assert.equal(addressMapFor(''), null);
});

test('Smash Remix 2.0.0 and 2.0.1 each have a map of their own name', () => {
  const remix200 = addressMapFor('S73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130');
  assert.equal(remix200?.name, 'smash-remix-2.0.0');
  assert.deepEqual(remix200?.battleStatus, { offset: 0x11, ongoing: 1, pointer: 0xa50e8 });
  const remix201 = addressMapFor('S7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403');
  assert.equal(remix201?.name, 'smash-remix-2.0.1');
  assert.deepEqual(remix201?.battleStatus, { offset: 0x11, ongoing: 1, pointer: 0xa50e8 });
});

test("a map's battle state is the one whose status byte the ROM is known by", () => {
  // The dormant copy at 0xa4ef8 passes every range check; only this ties
  // the map to the struct a match runs from (status at 0x800A4D19).
  for (const rom of Object.values(ROM_ADDRESSES)) {
    assert.equal(rom.map.vsBattleHeader + rom.battleStatus.offset, 0xa4d19, rom.name);
    assert.equal(rom.map.stocksBase, rom.map.vsBattleHeader + 0x20 + 0xb, rom.name);
  }
});

test('every map in the table is one the registry accepts', () => {
  for (const [hash, rom] of Object.entries(ROM_ADDRESSES)) {
    assert.match(hash, /^S[0-9a-f]{64}$/, `${rom.name}: key is not a ROM hash`);
    assert.equal(addressMapProblem(rom.map), null, rom.name);
    assert.equal(packAddressMap(rom.map).length, ADDRESS_MAP_ORDER.length);
  }
});

test('a map the registry would refuse is named', () => {
  const base = ROM_ADDRESSES[SSB64_US].map;
  assert.match(addressMapProblem({ ...base, sceneCurr: 0x800000 }) ?? '', /sceneCurr/);
  assert.match(addressMapProblem({ ...base, playerStride: 0x10000 }) ?? '', /playerStride/);
  assert.match(addressMapProblem({ ...base, vsBattleHeaderSize: 0 }) ?? '', /vsBattleHeaderSize/);
  assert.match(addressMapProblem({ ...base, rngSeed: 1.5 }) ?? '', /rngSeed/);
});

test('a map whose reads would run off the end of RDRAM is named', () => {
  const base = ROM_ADDRESSES[SSB64_US].map;
  // Each entry is in range on its own; the read it leads to is not.
  assert.match(addressMapProblem({ ...base, vsBattleHeader: 0x7ffff0, suddenDeathHeader: 0 }) ?? '', /battle header/);
  assert.match(addressMapProblem({ ...base, suddenDeathHeader: 0x7ffff0 }) ?? '', /sudden-death battle header/);
  assert.match(
    addressMapProblem({ ...base, suddenDeathHeader: 0x7fff00 }) ?? '',
    /sudden-death copy's last stock count/,
  );
  assert.match(addressMapProblem({ ...base, cssBase: 0x7ffe00 }) ?? '', /cssCharId/);
  assert.match(addressMapProblem({ ...base, stocksBase: 0x7fff00 }) ?? '', /stock count/);
  assert.match(addressMapProblem({ ...base, rngSeed: 0x7ffffe }) ?? '', /rngSeed/);
  assert.equal(addressMapProblem({ ...base, rngSeed: 0x7ffffc }), null);
});

test("a second copy's stock counts are found from the header, so they must come after it", () => {
  const base = ROM_ADDRESSES[SSB64_US].map;
  const early = { ...base, stocksBase: base.vsBattleHeader - 1 };
  assert.match(addressMapProblem(early) ?? '', /stocksBase is before vsBattleHeader/);
  assert.equal(addressMapProblem({ ...early, suddenDeathHeader: 0 }), null);
});

test('SSB64 US names the copy of the battle state a sudden death runs from', () => {
  // scvsbattle.c: in a sudden death gSCManagerBattleState (0x800A50E8) is
  // pointed at gSCManagerVSBattleState, 0x800A4EF8.
  assert.equal(ROM_ADDRESSES[SSB64_US].map.suddenDeathHeader, 0xa4ef8);
});

test('the plain-script pages reach it through KNCore', () => {
  assert.equal(KNCore.addressMapFor, addressMapFor);
});
