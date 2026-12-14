/**
 * Where the desync detector's fields live in each ROM's RAM.
 *
 * The core's hash registry (build/kn_rollback/kn_hash_registry.c) hashes a
 * few pieces of game state every frame: stock counts, the scene, the RNG
 * seed and so on. Where those are is different in every game, so the
 * addresses are data: the page looks its ROM up here and installs the map
 * (`kn_field_map_set`) before the match starts. A ROM that is not here gets
 * no detector, because under the wrong map the fields would be hashes of
 * unrelated memory with SSB64's names on them.
 *
 * Adding a ROM, and what its map has to pass before it goes in, is
 * docs/address-maps.md.
 */

/** One entry per value the registry reads. Offsets are N64 RDRAM offsets (address & 0x00ffffff). */
export interface AddressMap {
  /** P1's stock count, one byte; the next player's is `playerStride` on. */
  readonly stocksBase: number;
  readonly playerStride: number;
  /** The current scene, one byte. */
  readonly sceneCurr: number;
  readonly vsBattleHeader: number;
  readonly vsBattleHeaderSize: number;
  /** The game's RNG seed, four bytes. */
  readonly rngSeed: number;
  /** P1's character-select struct; the next player's is `cssStride` on. */
  readonly cssBase: number;
  readonly cssStride: number;
  /** Offsets of three four-byte fields within that struct. */
  readonly cssCharId: number;
  readonly cssCursorState: number;
  readonly cssSelectedFlag: number;
  readonly ftMotionCount: number;
  /** Holds an N64 pointer to the fighter structs; `ftBufferSize` bytes are hashed from there. */
  readonly ftBufferPtr: number;
  readonly ftBufferSize: number;
  /**
   * The second copy of the battle state, laid out like the one at
   * `vsBattleHeader`; 0 when the ROM has none. SSB64 runs a sudden death
   * from it (scvsbattle.c points gSCManagerBattleState at it), and the
   * registry hashes the stock counts and header of both copies, so a
   * divergence is seen whichever one the game is running from.
   */
  readonly suddenDeathHeader: number;
}

/**
 * The order the registry takes the values in: the `KN_MAP_*` enum in
 * build/kn_rollback/kn_hash_registry.h. tests/ts/address-maps.test.ts reads
 * that header and fails if the two drift.
 */
export const ADDRESS_MAP_ORDER = [
  'stocksBase',
  'playerStride',
  'sceneCurr',
  'vsBattleHeader',
  'vsBattleHeaderSize',
  'rngSeed',
  'cssBase',
  'cssStride',
  'cssCharId',
  'cssCursorState',
  'cssSelectedFlag',
  'ftMotionCount',
  'ftBufferPtr',
  'ftBufferSize',
  'suddenDeathHeader',
] as const satisfies readonly (keyof AddressMap)[];

/** The scene numbers the detector gates fields on. */
export interface SceneIds {
  readonly characterSelect: number;
  readonly stageSelect: number;
  readonly battle: number;
}

export interface RomAddresses {
  /** A short name for logs. */
  readonly name: string;
  readonly map: AddressMap;
  readonly scenes: SceneIds;
  /**
   * Where the battle header says a match is under way: a byte at `offset`
   * within it reads `ongoing`. Not hashed; the verifier in
   * tests/rb-two-player.mjs uses it to tell the live battle state from a
   * dormant copy of it.
   */
  readonly battleStatus: BattleStatus;
}

export interface BattleStatus {
  readonly offset: number;
  readonly ongoing: number;
  /**
   * The game's own pointer to the battle state it runs from (SSB64:
   * gSCManagerBattleState). During a normal match it names `vsBattleHeader`;
   * in a sudden death, `suddenDeathHeader`. Not hashed; the verifier checks
   * the first, and tests/hash-golden checks the second against a RAM dump.
   */
  readonly pointer: number;
}

/** What the page hands the detector: the map packed in registry order. */
export interface PackedRomAddresses {
  readonly name: string;
  readonly values: readonly number[];
  readonly scenes: SceneIds;
  readonly battleStatus: BattleStatus;
}

/**
 * SSB64 US. Each address is cited to the decomp in
 * build/kn_rollback/kn_gameplay_addrs.h and kn_hash_registry.h.
 *
 * The battle state is the struct the game is running the match from:
 * gSCManagerTransferBattleState at 0x800A4D08, which gSCManagerBattleState
 * (0x800A50E8) points at for a normal VS match. gSCManagerVSBattleState at
 * 0x800A4EF8, which this map used to name, is only used for sudden death;
 * during a match its status stays 0 and its stock counts stay 0, so hashes
 * of it never differed whatever the peers did. tests/hash-golden reads both
 * from a RAM dump of a match.
 */
const SSB64_US: RomAddresses = {
  name: 'ssb64-us',
  map: {
    stocksBase: 0xa4d33,
    playerStride: 0x74,
    sceneCurr: 0xa4ad0,
    vsBattleHeader: 0xa4d08,
    vsBattleHeaderSize: 32,
    rngSeed: 0x03b940,
    cssBase: 0x13ba88,
    cssStride: 0xbc,
    cssCharId: 0x48,
    cssCursorState: 0x54,
    cssSelectedFlag: 0x58,
    ftMotionCount: 0x130d94,
    ftBufferPtr: 0x130d84,
    ftBufferSize: 4096,
    suddenDeathHeader: 0xa4ef8,
  },
  scenes: { characterSelect: 16, stageSelect: 21, battle: 22 },
  battleStatus: { offset: 0x11, ongoing: 1, pointer: 0xa50e8 },
};

/**
 * Smash Remix 2.0.0. Matches `SSB64_US` layout, verified by
 * `docs/address-maps.md` steps 3–5 run on `Smash_Remix_2.0.0.z64`:
 * steps 3–4 at `LAT=50 JITTER=20` (`scene 16->22`, `status 1` at
 * `0x800a4d08`, stocks `0/0 3/3 2/3 2/2`, RNG moving,
 * `ftBufferPtr=0x80267dc8`, 0 mismatches, 0 flags) and step 5 `DESYNC_GUEST=1`
 * (0 flags before frame 1106, `stocks` confirmed on slot 0 on both host and
 * guest after frame 1106).
 */
const SMASH_REMIX_2_0_0: RomAddresses = { ...SSB64_US, name: 'smash-remix-2.0.0' };

/**
 * Smash Remix 2.0.1. Remix is built on SSB64 US and leaves these globals
 * where they are. One address has a source: smashremix/src/Global.asm:165
 * gives `game_status` as 0x800A4D19, the status byte of the battle state at
 * 0x800A4D08. The rest are SSB64's, taken on the evidence of
 * docs/address-maps.md steps 3 to 5 run on this ROM: the verifier's checks
 * pass, healthy matches raise no flag, and a changed stock count is flagged.
 * The sudden-death copy has not been seen in a Remix sudden death; the
 * verifier shows the game's battle-state pointer at SSB64's 0x800A50E8,
 * naming 0x800A4D08, so the three globals keep SSB64's layout, the second
 * copy between them.
 * Other Remix releases are other ROM hashes and have no map until those
 * steps are run on them.
 */
const SMASH_REMIX_2_0_1: RomAddresses = { ...SSB64_US, name: 'smash-remix-2.0.1' };

/** ROM hash (as the page computes it: `S` + SHA-256) to its addresses. */
export const ROM_ADDRESSES = {
  S15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d: SSB64_US,
  S73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130: SMASH_REMIX_2_0_0,
  S7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403: SMASH_REMIX_2_0_1,
} satisfies Record<string, RomAddresses>;

const hasMap = (romHash: string): romHash is keyof typeof ROM_ADDRESSES => Object.hasOwn(ROM_ADDRESSES, romHash);

const RDRAM_SIZE = 0x800000;
const PLAYERS = 4;
const SPAN_MAX = 0x10000;
const SPANS: ReadonlySet<keyof AddressMap> = new Set([
  'playerStride',
  'vsBattleHeaderSize',
  'cssStride',
  'cssCharId',
  'cssCursorState',
  'cssSelectedFlag',
  'ftBufferSize',
]);

/**
 * Why this map must not be installed, or null if it is sound. It covers
 * `kn_field_map_set`'s own rules (every entry in range) and one the registry
 * does not check: that every read the map leads to stays inside RDRAM. A
 * read that runs off the end hashes to 0 in the registry, which the
 * detector takes for "no data", so the field would silently go unchecked.
 */
export const addressMapProblem = (map: AddressMap): string | null => {
  for (const key of ADDRESS_MAP_ORDER) {
    const value = map[key];
    const limit = SPANS.has(key) ? SPAN_MAX : RDRAM_SIZE;
    if (!Number.isInteger(value) || value < 0 || value >= limit) return `${key}=${value} is not in [0, ${limit})`;
  }
  if (map.vsBattleHeaderSize === 0) return 'vsBattleHeaderSize is 0';
  if (map.ftBufferSize === 0) return 'ftBufferSize is 0';
  // The second copy's stock counts sit at the live ones' distance from the
  // header (kn_field_map_set refuses a map where they come before it).
  if (map.suddenDeathHeader !== 0 && map.stocksBase < map.vsBattleHeader) {
    return 'stocksBase is before vsBattleHeader, so the sudden-death copy has no stock counts to read';
  }
  const lastPlayer = PLAYERS - 1;
  const reads: readonly (readonly [string, number])[] = [
    ["the last player's stock count", map.stocksBase + lastPlayer * map.playerStride + 1],
    ['sceneCurr', map.sceneCurr + 1],
    ['the battle header', map.vsBattleHeader + map.vsBattleHeaderSize],
    ['rngSeed', map.rngSeed + 4],
    ["the last player's cssCharId", map.cssBase + lastPlayer * map.cssStride + map.cssCharId + 4],
    ["the last player's cssCursorState", map.cssBase + lastPlayer * map.cssStride + map.cssCursorState + 4],
    ["the last player's cssSelectedFlag", map.cssBase + lastPlayer * map.cssStride + map.cssSelectedFlag + 4],
    ['ftMotionCount', map.ftMotionCount + 4],
    ['ftBufferPtr', map.ftBufferPtr + 4],
    ...(map.suddenDeathHeader === 0
      ? []
      : ([
          ['the sudden-death battle header', map.suddenDeathHeader + map.vsBattleHeaderSize],
          [
            "the sudden-death copy's last stock count",
            map.suddenDeathHeader + (map.stocksBase - map.vsBattleHeader) + lastPlayer * map.playerStride + 1,
          ],
        ] as const)),
  ];
  for (const [what, end] of reads) {
    if (end > RDRAM_SIZE) return `${what} would be read past the end of RDRAM`;
  }
  return null;
};

export const packAddressMap = (map: AddressMap): number[] => ADDRESS_MAP_ORDER.map((key) => map[key]);

/** The addresses for a ROM, packed for the registry; null if the ROM has no map. */
export const addressMapFor = (romHash: string | null | undefined): PackedRomAddresses | null => {
  if (!romHash || !hasMap(romHash)) return null;
  const rom = ROM_ADDRESSES[romHash];
  // The table is checked by its tests; this keeps an unsound entry from
  // reaching the core if one ever slips in.
  if (addressMapProblem(rom.map) !== null) return null;
  return { name: rom.name, values: packAddressMap(rom.map), scenes: rom.scenes, battleStatus: rom.battleStatus };
};
