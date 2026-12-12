export interface TelemetryAddressMap {
  readonly sceneCurrAddr: number;
  readonly stocksBaseAddr: number;
  readonly playerStride: number;
  readonly battleSceneId: number;
}

export interface KnownRomEntry {
  readonly sha256: string;
  readonly game: string;
  readonly gameId: 'ssb64' | 'smash-remix';
  readonly region: 'US';
  readonly format: 'z64';
  /** Null until independently verified on that exact ROM build (matches tests/ts/address-maps.test.ts). */
  readonly telemetry: TelemetryAddressMap | null;
}

export interface Ssb64OnlineCheat {
  readonly desc: string;
  readonly code: string;
}

export const VANILLA_SSB64_SHA256 = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';

export const SSB64_ONLINE_CHEATS: readonly Ssb64OnlineCheat[] = [
  { desc: 'Have All Characters', code: '810A4938 0FF0' },
  { desc: 'Have Mushroom Kingdom', code: '800A4937 00FF' },
  { desc: 'Stock Mode', code: '800A4D0B 0002' },
  { desc: '5 Stocks', code: '800A4D0F 0004' },
  { desc: 'Timer On', code: '800A4D11 0001' },
  { desc: 'Items Off', code: '800A4D24 0000' },
  { desc: 'No Wind', code: '810BA9F1 0000+800BA9F3 0000' },
];

const VERIFIED_SSB64_TELEMETRY: TelemetryAddressMap = {
  sceneCurrAddr: 0x0a4ad0,
  stocksBaseAddr: 0x0a4d33,
  playerStride: 0x74,
  battleSceneId: 0x16,
};

/**
 * Verified ROM SHA-256 registry (D6, D14).
 * Unknown ROMs and unverified ROM builds (such as Smash Remix 2.0.0) run normally
 * with RAM telemetry marked unavailable (`telemetry: null`).
 */
export const KNOWN_ROMS: readonly KnownRomEntry[] = [
  {
    sha256: VANILLA_SSB64_SHA256,
    game: 'Super Smash Bros.',
    gameId: 'ssb64',
    region: 'US',
    format: 'z64',
    telemetry: VERIFIED_SSB64_TELEMETRY,
  },
  {
    sha256: '73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130',
    game: 'Smash Remix 2.0.0',
    gameId: 'smash-remix',
    region: 'US',
    format: 'z64',
    telemetry: null,
  },
  {
    sha256: '7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403',
    game: 'Smash Remix 2.0.1',
    gameId: 'smash-remix',
    region: 'US',
    format: 'z64',
    telemetry: VERIFIED_SSB64_TELEMETRY,
  },
];

export function findKnownRom(sha256: string): KnownRomEntry | null {
  const clean = sha256.toLowerCase().replace(/^s/, '');
  for (const entry of KNOWN_ROMS) {
    if (entry.sha256 === clean) return entry;
  }
  return null;
}
